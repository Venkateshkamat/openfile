#!/usr/bin/env python3
"""
Independent OpenFile v1 handshake + AEAD frame codec, written from docs/ARCHITECTURE.md section 7
(not translated from the TypeScript). Used only by the interop tests.

Modes
  client|server   speak the protocol over stdin/stdout (the byte stream IS the connection)
  kat             print a deterministic known-answer transcript as JSON (fixed keys and nonces)

Diagnostics go to stderr, one event per line:
  SAS <6 digits> / PEER <deviceId> <name> / REJECT <why> / RECV <hex payload>
"""
import argparse
import base64
import hashlib
import hmac
import json
import os
import struct
import sys

from cryptography.exceptions import InvalidSignature, InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

MAX_HANDSHAKE = 96
MAX_AUTH = 2048
MAX_CONTROL = 4 * 1024 * 1024
MAX_DATA = 64 * 1024 + 17


class Reject(Exception):
    pass


def log(*parts):
    sys.stderr.write(" ".join(str(p) for p in parts) + "\n")
    sys.stderr.flush()


def sha256(*parts):
    h = hashlib.sha256()
    for p in parts:
        h.update(p)
    return h.digest()


def hkdf(ikm, salt, info, n):
    return HKDF(algorithm=hashes.SHA256(), length=n, salt=salt, info=info).derive(ikm)


def raw_pub(priv):
    return priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)


def device_id(pk):
    return sha256(pk)[:16].hex()


def frame(body):
    return struct.pack(">I", len(body)) + body


def read_exact(stream, n):
    buf = b""
    while len(buf) < n:
        chunk = stream.read(n - len(buf))
        if not chunk:
            raise EOFError()
        buf += chunk
    return buf


def read_frame(stream, max_body):
    header = read_exact(stream, 4)
    (length,) = struct.unpack(">I", header)
    if length == 0 or length > max_body:
        raise Reject("frame length %d over limit %d" % (length, max_body))
    return header + read_exact(stream, length)


class Cipher:
    """One AES-256-GCM key per direction; nonce = 4 zero bytes || u64 BE counter; AAD = length header."""

    def __init__(self, send_key, recv_key):
        self.send_key, self.recv_key = send_key, recv_key
        self.send_ctr = 0
        self.recv_ctr = 0

    @staticmethod
    def nonce(ctr):
        return b"\x00" * 4 + struct.pack(">Q", ctr)

    def seal(self, ftype, payload=b""):
        if self.send_ctr >= 2**64:
            raise Reject("counter exhausted")
        plain = bytes([ftype]) + payload
        header = struct.pack(">I", len(plain) + 16)
        ct = AESGCM(self.send_key).encrypt(self.nonce(self.send_ctr), plain, header)
        self.send_ctr += 1
        return header + ct

    def open(self, whole):
        header, body = whole[:4], whole[4:]
        if struct.unpack(">I", header)[0] != len(body) or len(body) < 17:
            raise Reject("bad frame")
        try:
            plain = AESGCM(self.recv_key).decrypt(self.nonce(self.recv_ctr), body, header)
        except InvalidTag:
            raise Reject("bad tag")
        self.recv_ctr += 1
        return plain[0], plain[1:]


def b64(b):
    return base64.b64encode(b).decode("ascii")


def auth_payload(seed_key, h, role, pk_peer, info):
    pk = raw_pub(seed_key)
    if role == "client":
        msg = b"openfile/v1 client auth" + h + pk
    else:
        msg = b"openfile/v1 server auth" + h + pk_peer + pk
    sig = seed_key.sign(msg)
    obj = {"pk": b64(pk), "sig": b64(sig), "name": info["name"], "host": info["host"], "editor": info["editor"]}
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def parse_auth(raw):
    obj = json.loads(raw.decode("utf-8"))
    if sorted(obj.keys()) != ["editor", "host", "name", "pk", "sig"]:
        raise Reject("auth keys")
    pk = base64.b64decode(obj["pk"], validate=True)
    sig = base64.b64decode(obj["sig"], validate=True)
    if len(pk) != 32 or len(sig) != 64:
        raise Reject("auth lengths")
    return pk, sig, obj


def derive(ss, h):
    k_c2s = hkdf(ss, h, b"openfile/v1 c2s", 32)
    k_s2c = hkdf(ss, h, b"openfile/v1 s2c", 32)
    sas = struct.unpack(">I", hkdf(ss, h, b"openfile/v1 sas", 4))[0] % 1000000
    return k_c2s, k_s2c, "%06d" % sas


def check_zero(ss):
    if ss == b"\x00" * 32:
        raise Reject("all-zero shared secret")


def dh(priv, peer_raw):
    ss = priv.exchange(X25519PublicKey.from_public_bytes(peer_raw))
    check_zero(ss)
    return ss


def verify(pk, sig, msg):
    try:
        Ed25519PublicKey.from_public_bytes(pk).verify(sig, msg)
    except InvalidSignature:
        raise Reject("bad signature")


# ---- roles -----------------------------------------------------------------------------------

def run_client(rin, rout, seed, info, expected_id, eph=None, nonce=None):
    ident = Ed25519PrivateKey.from_private_bytes(seed)
    eph = eph or X25519PrivateKey.generate()
    nonce = nonce or os.urandom(32)
    eph_pub = raw_pub(eph)
    f1 = frame(b"\x01\x01" + sha256(b"openfile/v1 commit", eph_pub, nonce))
    rout.write(f1)
    rout.flush()
    f2 = read_frame(rin, MAX_HANDSHAKE)
    if len(f2) != 4 + 66 or f2[4] != 2 or f2[5] != 1:
        raise Reject("bad hello")
    eph_s = f2[6:38]
    f3 = frame(b"\x03\x01" + eph_pub + nonce)
    h = sha256(b"openfile/v1 transcript", f1, f2, f3)
    k_c2s, k_s2c, sas = derive(dh(eph, eph_s), h)
    cipher = Cipher(k_c2s, k_s2c)
    log("SAS", sas)
    rout.write(f3 + cipher.seal(1, auth_payload(ident, h, "client", None, info)))
    rout.flush()
    server_auth = read_frame(rin, MAX_AUTH)
    ftype, payload = cipher.open(server_auth)
    if ftype != 1:
        raise Reject("auth type")
    pk_s, sig_s, obj = parse_auth(payload)
    if device_id(pk_s) != expected_id:
        raise Reject("identity-mismatch")
    verify(pk_s, sig_s, b"openfile/v1 server auth" + h + raw_pub(ident) + pk_s)
    log("PEER", device_id(pk_s), obj["name"])
    return cipher


def run_server(rin, rout, seed, info, eph=None, nonce=None):
    ident = Ed25519PrivateKey.from_private_bytes(seed)
    eph = eph or X25519PrivateKey.generate()
    nonce = nonce or os.urandom(32)
    f1 = read_frame(rin, MAX_HANDSHAKE)
    if len(f1) != 4 + 34 or f1[4] != 1 or f1[5] != 1:
        raise Reject("bad commit")
    commit = f1[6:]
    f2 = frame(b"\x02\x01" + raw_pub(eph) + nonce)
    rout.write(f2)
    rout.flush()
    f3 = read_frame(rin, MAX_HANDSHAKE)
    if len(f3) != 4 + 66 or f3[4] != 3 or f3[5] != 1:
        raise Reject("bad reveal")
    eph_c, nonce_c = f3[6:38], f3[38:70]
    if not hmac.compare_digest(sha256(b"openfile/v1 commit", eph_c, nonce_c), commit):
        raise Reject("commit mismatch")
    h = sha256(b"openfile/v1 transcript", f1, f2, f3)
    k_c2s, k_s2c, sas = derive(dh(eph, eph_c), h)
    cipher = Cipher(k_s2c, k_c2s)
    log("SAS", sas)
    ftype, payload = cipher.open(read_frame(rin, MAX_AUTH))
    if ftype != 1:
        raise Reject("auth type")
    pk_c, sig_c, obj = parse_auth(payload)
    verify(pk_c, sig_c, b"openfile/v1 client auth" + h + pk_c)
    rout.write(cipher.seal(1, auth_payload(ident, h, "server", pk_c, info)))
    rout.flush()
    log("PEER", device_id(pk_c), obj["name"])
    return cipher


def session(cipher, rin, rout, tamper):
    """After auth: say hello, optionally send one corrupted frame, then echo until EOF."""
    rout.write(cipher.seal(1, b"hello from python"))
    if tamper:
        bad = bytearray(cipher.seal(1, b"this frame is corrupted"))
        bad[-1] ^= 0x01
        rout.write(bytes(bad))
    rout.flush()
    while True:
        try:
            whole = read_frame(rin, MAX_CONTROL)
        except EOFError:
            return 0
        try:
            ftype, payload = cipher.open(whole)
        except Reject as e:
            log("REJECT", "frame:", e)
            return 3
        if ftype == 3:
            continue
        log("RECV", ftype, payload.hex())
        rout.write(cipher.seal(ftype, b"echo:" + payload))
        rout.flush()


# ---- known-answer transcript -------------------------------------------------------------------

def kat():
    c_eph = X25519PrivateKey.from_private_bytes(b"\x11" * 32)
    s_eph = X25519PrivateKey.from_private_bytes(b"\x33" * 32)
    c_nonce, s_nonce = b"\x22" * 32, b"\x44" * 32
    c_seed, s_seed = b"\x55" * 32, b"\x66" * 32
    c_info = {"name": "Alice", "host": "Alice-MBP", "editor": "VS Code"}
    s_info = {"name": "Bob", "host": "Bobs-ThinkPad", "editor": "Cursor"}
    c_id, s_id = Ed25519PrivateKey.from_private_bytes(c_seed), Ed25519PrivateKey.from_private_bytes(s_seed)

    f1 = frame(b"\x01\x01" + sha256(b"openfile/v1 commit", raw_pub(c_eph), c_nonce))
    f2 = frame(b"\x02\x01" + raw_pub(s_eph) + s_nonce)
    f3 = frame(b"\x03\x01" + raw_pub(c_eph) + c_nonce)
    h = sha256(b"openfile/v1 transcript", f1, f2, f3)
    ss = dh(c_eph, raw_pub(s_eph))
    k_c2s, k_s2c, sas = derive(ss, h)
    client, server = Cipher(k_c2s, k_s2c), Cipher(k_s2c, k_c2s)
    c_auth = client.seal(1, auth_payload(c_id, h, "client", None, c_info))
    s_auth = server.seal(1, auth_payload(s_id, h, "server", raw_pub(c_id), s_info))
    out = {
        "clientEphPriv": (b"\x11" * 32).hex(),
        "clientNonce": c_nonce.hex(),
        "serverEphPriv": (b"\x33" * 32).hex(),
        "serverNonce": s_nonce.hex(),
        "clientSeed": c_seed.hex(),
        "serverSeed": s_seed.hex(),
        "clientDeviceId": device_id(raw_pub(c_id)),
        "serverDeviceId": device_id(raw_pub(s_id)),
        "frame1": f1.hex(),
        "frame2": f2.hex(),
        "frame3": f3.hex(),
        "H": h.hex(),
        "sharedSecret": ss.hex(),
        "keyC2S": k_c2s.hex(),
        "keyS2C": k_s2c.hex(),
        "sas": sas,
        "clientAuthFrame": c_auth.hex(),
        "serverAuthFrame": s_auth.hex(),
        "clientDataFrame": client.seal(2, b"hello").hex(),
        "serverControlFrame": server.seal(1, b'{"t":"accept"}').hex(),
        "keepaliveFrame": client.seal(3).hex(),
    }
    print(json.dumps(out, indent=2))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("mode", choices=["client", "server", "kat"])
    ap.add_argument("--seed", help="Ed25519 seed, hex")
    ap.add_argument("--name", default="PyPeer")
    ap.add_argument("--host", default="py-host")
    ap.add_argument("--editor", default="python")
    ap.add_argument("--peer-id", help="client only: device id we intend to reach")
    ap.add_argument("--tamper", action="store_true", help="send one corrupted frame after the hello")
    a = ap.parse_args()
    if a.mode == "kat":
        kat()
        return 0
    rin, rout = sys.stdin.buffer, sys.stdout.buffer
    info = {"name": a.name, "host": a.host, "editor": a.editor}
    seed = bytes.fromhex(a.seed)
    try:
        if a.mode == "client":
            cipher = run_client(rin, rout, seed, info, a.peer_id)
        else:
            cipher = run_server(rin, rout, seed, info)
        return session(cipher, rin, rout, a.tamper)
    except Reject as e:
        log("REJECT", e)
        return 4
    except EOFError:
        log("REJECT", "eof")
        return 5


if __name__ == "__main__":
    sys.exit(main())
