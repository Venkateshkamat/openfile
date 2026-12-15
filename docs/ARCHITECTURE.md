# OpenFile: architecture and spec (v3)

OpenFile is a VS Code / Cursor extension that sends files and folders between people on the same Wi-Fi (local network), with a sidebar panel in a monospace "schematic" style. This document is the source of truth for implementation and validation. Anything not covered here must be raised with the orchestrator, never guessed.

## 1. Product decisions (made by the owner, fixed)

| Topic | Decision |
| --- | --- |
| UI | The **"schematic"** design (§8): an opaque, monospace sidebar with dotted and dashed red ink, numbered sections, one drop zone, a small connection diagram of the people nearby, a Send button per person, and a banner for incoming requests. Dark, light and high contrast, following the editor theme. |
| Discoverable | Setting, **on by default**. **Off = fully off**: no sockets and no peer list; the user can neither send nor receive. The panel explains how to turn it back on. |
| Identity | The user must pick a **display name** before OpenFile goes on the network. Names need not be unique. |
| First run | One notification on first startup: "Set your name to start sharing", with a button that opens the panel's name card. Shown once, in one window. OpenFile is invisible on the network until named. |
| Device label | Under each name: **computer name + editor**, for example `Sams-ThinkPad · Cursor`. |
| Contents | **Files and folders**, in any mix, in one send. The folder structure is rebuilt on the receiver. |
| Size limit | **2 GB total per send** (SI: 2,000,000,000 bytes) and at most 10,000 entries. Enforced by both sender and receiver. All sizes are displayed in SI units (KB = 1000 B), like Finder. |
| Consent | The receiver gets a prompt and nothing is written unless they **Accept**. Requests expire after **5 minutes**. |
| Security | End-to-end encrypted. Both screens show the same 6-digit **verification code**. Devices are **remembered (pinned)** after a verified transfer. A loud warning appears if a known name/computer shows up with a different key. |
| Verification on first contact | **Both sides confirm the code once** per pair of devices. The sender confirms **before** the receiver sees any file names (single code + Yes/No). The receiver's Accept for a new or flagged sender reads **"Accept · code matches"**. Later transfers between pinned devices skip both steps. |
| Re-trust | A `⚠ New identity` warning clears after a verified transfer with that device completes: the new key is pinned and the old pin is removed. Each person row has a ⋯ menu with **Forget device**. |
| After receive | Notification with **Reveal in Finder/Explorer**, plus **Open** (single file only, opens in the editor via `vscode.open`, never in an external app). Received files are marked as downloaded (macOS quarantine, Windows Mark-of-the-Web). |
| Save location | **Downloads** by default, changeable with the `openfile.saveLocation` setting. Name clashes become `name (1).ext`. |
| Fallback | **Connect by IP** for networks that block discovery broadcast. |
| Store name | Display name **OpenFile**, extension id `venkateshkamat.openfile`. |
| Editors | VS Code and Cursor. `engines.vscode` is `^1.90.0` (Node 20 era); tested on VS Code 1.90.0, latest VS Code, and Cursor. |

Orchestrator decisions (low risk; revisit if the owner objects):

- Only local `file:` resources can be sent. In remote and virtual windows the Explorer menu is hidden, and non-`file` URIs from the picker are refused with a message.
- Decline and expiry put that device id on a 30 s cooldown. During it, new requests from that device are answered `busy` (not "declined"). There is no explicit block UI.
- Disk-path sends skip symlinks and special files and tell the user how many were skipped. Dropped folders contain whatever the browser engine exposes (documented).
- Computer name: on macOS, `scutil --get ComputerName`, read once per activation by the leader in the background, falling back to `os.hostname()`. On other platforms, `os.hostname()`. A trailing `.local` is stripped, and the result is capped at 64 characters.
- Connect by IP to a machine running both VS Code and Cursor reaches only one of them, because of UDP unicast port sharing (documented).
- Each editor profile is its own device: VS Code, Cursor, and separate profiles or user-data-dirs each have their own key and name.
- Known limitation (documented): VS Code cannot raise an OS-level alert. A request is seen when the user is in the editor, through the panel banner, the status bar item, or a notification. The 5-minute expiry covers this.

## 2. Efficiency rules (hard requirements)

The extension must use close to no CPU unless the user is sending or receiving.

1. **No polling while idle.**
   - Every timer in `src/` is created through the injected `Scheduler` (`core/scheduler.ts`). Global `setTimeout`/`setInterval` are banned elsewhere: a unit test scans the sources, and `webview/` gets its own tiny wrapper.
   - The only repeating timer is the discovery refresh. It runs **only while some window has the panel visible and that window is focused**.
   - One-shot timers are allowed only when tied to in-flight work: handshakes, pending requests, connection keepalive/idle, and retry backoff.
2. Idle sockets wake only for OpenFile's own UDP group and port (not mDNS on 5353).
3. Network changes are detected by events only: window focus, panel becoming visible, and socket `error` events.
   - Known limitation: a backgrounded leader may keep stale multicast memberships after a Wi-Fi roam until a window is focused. TCP receive is unaffected.
4. **Webview visibility is driven by the extension.** The spike showed that `document.hidden` never changes in a hidden view.
   - The extension forwards `WebviewView.onDidChangeVisibility` to the webview as `{type:'visibility', visible}`.
   - While hidden, the webview runs no timers or rAF loops and gets the `paused` class (`animation-play-state: paused`; spinner removed).
   - The spinner (a small rotating dotted ring in the header, next to `SEARCHING`) runs only while discovering. It is the only animation: the dot-grid background is static, and hover and focus states never animate. `prefers-reduced-motion` is respected.
   - Progress renders at most 10 times per second, through the CSSOM and text only; it never re-renders a section.
   - The stylesheet is opaque: no `backdrop-filter`, no blur, no translucent colours, no gradients other than the static dot grid and the dotted progress bar.
5. Activation (`onStartupFinished`):
   - It only reads state, elects the hub, and, in the leader, starts the engine if the profile is named and discoverable.
   - Secret store access is async with a 5 s timeout and never blocks `activate()`.
   - No file system scans.
6. Transfers stream with backpressure at every hop (disk, webview, IPC, socket). Data frames are 64 KiB or less, and no whole file is ever buffered.
7. All of this is measured (§10).

## 3. Process model: one engine per editor profile

Each editor window has its own extension host. A single **leader** per (user, app, profile) runs the engine. All windows, including the leader's own, are thin UI shells.

### 3.1 Endpoint

- `hubId = sha256(appName + '\0' + globalStorageUri.fsPath)`, first 12 hex characters.
- **macOS/Linux:** a Unix socket at `<dir>/of-<hubId>[-n].sock`.
  - `<dir>` is chosen in this order, avoiding temp folders the OS cleans during long sessions:
    - macOS: `~/Library/Caches/openfile-ipc`.
    - Linux: `$XDG_RUNTIME_DIR/openfile` if set (and absolute), otherwise `${XDG_CACHE_HOME:-~/.cache}/openfile-ipc`.
    - Then `~/.openfile-ipc`, and as the last resort on any platform `os.tmpdir()/openfile-<uid>`.
    - It is created `0700`.
  - The leader records the socket's `(dev, ino)` after listening and re-verifies it on events: client connect or disconnect, and window focus or panel open (`hub.verify()`). A missing path is re-created by re-listening. A path now owned by another instance makes this leader step down and re-elect. A server whose path may belong to someone else is never closed in a way that unlinks the other owner's socket (hard-link preserve). An unref'd `fs.watch` on the socket directory also triggers the re-check. The leader writes `of-<hubId>.leader` (`{pid, iid, gen}`): a window that wins the bind while another live leader of the same generation is recorded waits up to 1 s for it to step down and join. While it waits it touches the socket directory (immediately, then after 25 ms, 50 ms, 100 ms and so on) so a leader whose directory watch lost the change still re-checks. Stale-lock breaking goes through a `<lock>.break` gate created with `wx`, so only one contender removes a stale lock.
  - If `<dir>` already exists, `lstat` it. It must not be a symlink, must be owned by `process.getuid()`, and must have mode `0700`. If any check fails, use `os.homedir()/.openfile-ipc` with the same checks.
  - The socket path must be ≤ 100 bytes. Otherwise use the next directory.
- **Windows:** a named pipe, `\\.\pipe\openfile-<hubId>[-n]`.
- `[-n]` is an endpoint generation suffix (§3.3, squatting).

### 3.2 Election

The election is a state machine, and every loop is bounded.

1. **Listen.**
   - On success, take the self-check: connect to the endpoint and run auth. If the instance nonce that answers is ours, become **leader**; otherwise close the server and go to step 2.
   - On `EADDRINUSE`, go to step 2.
2. **Connect as a client.**
   - On success plus auth, this window is a client.
   - On `ECONNREFUSED` or `ENOENT`, go to step 3.
3. **Lock.** `open(<dir>/of-<hubId>.lock, 'wx')` and write the pid.
   - On `EEXIST`: if the holder's pid is dead, or the lock is more than 10 s old, remove it and retry. Otherwise wait a random 50–250 ms and go to step 2.
   - **Holding the lock:** try to connect again. If that succeeds, release the lock and become a client. If it is still refused, unlink the socket, listen, run the self-check, become leader, and **then** release the lock.
4. After 20 failed rounds, run **standalone** and log it. Standalone means one leader per window, using a window-unique hubId suffix and **its own key**, so it never announces a duplicate device id. The panel shows "Coordination unavailable — this window runs separately."
5. When a client's connection to the leader closes, wait a random 0–200 ms and go to step 1.

Windows named pipes have no stale files, but the same machine and lock rules apply. The lock lives in `globalStorageUri`.

### 3.3 IPC authentication (the token never travels)

- **Token:** 32 random bytes in `globalStorageUri/ipc.token`, mode `0600`. Create it with `open('wx')`; on `EEXIST`, read the existing file. Run `mkdir -p` first.
- **Mutual HMAC exchange:**
  1. Client → server: `nC`.
  2. Server → client: `nS` and `HMAC(token, "server" ‖ nC ‖ nS)`.
  3. The client verifies, then sends `HMAC(token, "client" ‖ nC ‖ nS)`.
  - All checks use `timingSafeEqual`.
- **Squatting:** if a client fails to verify the server, it bumps the endpoint generation suffix `-n` (up to 3) and re-runs the election there. It also shows a warning once: "Another program is using OpenFile's local channel."

### 3.4 IPC protocol

- **Framing:** `[u32 header length][u32 payload length][JSON header][binary payload]`.
  - Header: at most 8 MiB, so a staged entry list or a multi-select of 10,000 paths fits.
  - Payload: at most 1 MiB, used for dropped-file chunks.
  - Every message carries `v:1`. An unknown `v` closes the connection.
- **Requests and timeouts:** requests carry an `id` and get exactly one response. The timeout is 15 s for control messages and 30 s for a chunk. There are no heartbeats.

### 3.5 Persistent state (single writer)

- The leader's engine alone owns all persistent state. It does not use `globalState`, because of cross-window Memento caching.
- The state lives in `globalStorageUri/state.json`, written atomically (temp file, then rename). It holds:
  - the name,
  - the first-run flag,
  - known devices,
  - history,
  - the active key store.
- The extension reads `discoverable` and `saveLocation` from the configuration and passes them to the engine.

### 3.6 Keys

- The key is stored under SecretStorage key `openfile.key.<hubId>`, so each profile is its own device.
- **Key states:**
  - **Generate:** only when the store definitively reports that no key exists.
  - **Timeout:** the identity is **pending**. The engine does not go online and retries on the next focus or panel open.
  - **Definitive error from SecretStorage:** use a `0600` key file in globalStorage, record `keyStore:"file"` in `state.json`, and show a one-time warning.
- Never regenerate while any recorded store holds a key.

### 3.7 Routing and failover

- **Routing:**
  - Windows report focus and panel visibility to the leader.
  - Prompts and the first-run notification go to the most recently focused window.
  - A resolution anywhere, or a disconnect, clears the prompt in all windows.
- **Failover:**
  - When the leader closes, its in-flight transfers abort and are reported, and the clients re-elect.
  - The new leader re-announces, because the TCP port has changed.
  - A sender that hits `ECONNREFUSED` re-queries once.
- **Data paths:**
  - Dropped files live in the webview of the window they were dropped on. Their bytes flow webview → that extension host → IPC (if a client) → leader → network.
  - The spike showed that a retained webview is serviced at ~400 MB/s even while hidden or collapsed, so sends continue when the panel is hidden.
  - Disk-path sends are read by the leader directly.

### 3.8 Manifest capabilities

`extensionKind: ["ui"]`, `capabilities.untrustedWorkspaces.supported: true`, `virtualWorkspaces: true`.

## 4. Source layout

```
src/
  core/            vscode-free engine; plain-Node unit tests; reused by the headless test peer
    scheduler.ts     the only timer factory (fake in tests)
    crypto.ts        keys, handshake, AEAD frame codec, SAS
    framing.ts       length-prefixed reader/writer with per-state limits
    protocol.ts      wire encodings + strict validators
    paths.ts         sanitize/validate/dedupe paths, collision naming, display-safe text
    ratelimit.ts     bounded token buckets / LRU maps (lazy pruning, no timers)
    discovery.ts     UDP discovery (sockets injected)
    transfer/        sender.ts, receiver.ts, sources.ts, placer.ts
    identity.ts      device id, pinning/TOFU rules
    store.ts         atomic state.json persistence
    engine.ts        orchestration; message API used by UI shells
    limits.ts        every numeric limit/constant (overridable in tests)
    platform.ts      Downloads, computer name, local IPv4s, quarantine/MOTW
  hub/             endpoint, election, IPC framing/auth, leader/client adapters
  ui/              PanelProvider, prompts/notifications, status bar, commands, settings
  webview/         panel.ts + panel.css (schematic design) → esbuild → dist/media
  extension.ts     wiring only
test/  unit/ integration/ peer/ interop/
scripts/  check-release.js, make-icon.js
```

A unit test enforces that `src/core` and `src/hub` never import `vscode`.

## 5. Identity

- **Display name:** 1–32 characters after trimming. Removed characters: C0/C1 controls, bidi controls (U+202A–202E, U+2066–2069), and zero-width characters (U+200B–200F, U+FEFF). The same sanitizer is used for any displayed remote text: names, hosts, file names.
- **Device id:** the first 16 bytes of SHA-256(raw Ed25519 public key), as hex.
- **Short fingerprint:** `#` plus the first 4 hex characters of the id. It is shown in the ⋯ menu, and next to the name whenever two visible peers share a name.
- **Pinned devices:** id → {name, host, editor, firstSeen, lastSeen}.
  - **Sender side:** the sender pins the receiver when a transfer completes and the receiver was already pinned or the sender confirmed the code.
  - **Receiver side:** the receiver pins the sender when a transfer completes and the sender was already pinned or the receiver accepted with "Accept · code matches".
  - When pinning a new id whose (name, host) equals an existing pin, that old pin is removed (re-trust).
- **Peer badges:**
  - **`New device`:** not pinned and not flagged.
  - **`⚠ New identity`:** (name, host) equals a pinned device but the id differs.
  - **"was <old name>":** a soft note when a pinned id shows up with a changed name or host.
- **Forget device:** removes the pin.

## 6. Discovery (UDP, IPv4)

**Constants:** multicast group `239.255.70.70`, port `41917`, TTL 1. All are overridable in tests.

**Sockets:**
- **Listener:** bound to `0.0.0.0:41917` with `reuseAddr`. It joins the group once per eligible interface, each join in its own try/catch.
- **Eligible interfaces:** non-internal IPv4, not 169.254/16, not point-to-point or virtual. Excluded by name prefix: `utun`, `tun`, `tap`, `ppp`, `ipsec`, `docker`, `br-`, `veth`, `vmnet`, `vboxnet`, `awdl`, `llw`, `bridge`, `zt`. Also excluded by containing (case-insensitive) `vEthernet`, `VirtualBox`, `VMware`, `Hyper-V`, `Npcap`, `Loopback`. At most 16 interfaces.
- **Senders:** one socket per eligible interface, bound to `<ifaceIP>:0`, with `setMulticastInterface` set once.
- **Errors:** every socket has an `error` handler. Errors mark the network for a rebuild on the next focus or panel-visible event.
- **Port in use:** if 41917 cannot be bound, the panel shows "Discovery unavailable on this computer (port 41917 in use)". Connect by IP is then unavailable too.

**Intake limits:** applied *before* parsing or verifying.
- At most 20 packets/s per source IP and 200/s globally.
- Datagrams over 1,200 bytes are dropped.
- A test covers worst-case 4-byte UTF-8 names and hosts, which must fit in an announce.

**Wire format:** `{"p":"<payload JSON string>","s":"<base64 sig>"}`. The signature covers `"openfile/v1 " + kind + "\n" + p` exactly as received. The payload has `v:1` and `kind`; an unknown `v` is ignored.

| Kind | Payload | Signed |
| --- | --- | --- |
| `announce` | {v, kind, id, pk, name, host, editor, os, tcpPort, ts, qn?} | Yes |
| `query` | {v, kind, qn (16 random bytes, b64), replyPort ≥ 1024} | No |
| `bye` | {v, kind, id, pk, ts} | Yes |

**Verification:**
- `id == hash(pk)`.
- The signature is valid.
- The id is not ours.
- `ts ≥` the highest `ts` stored for this id. Equal `ts` is allowed, because one announce goes out through several interfaces.
- Duplicates are dropped by `(id, ts, sourceIP)`.
- The stored `ts` is forgotten when the peer entry is removed, so a peer whose clock steps backward reappears after expiry.
- Nonce, ts and rate maps are bounded LRUs (512 entries) with lazy pruning.

**Addresses:**
- Each peer keeps up to 4 candidates `{ip, port, lastConfirmed}`.
- An announce carrying one of our outstanding `qn` *confirms* its source address. An unsolicited announce only *adds* a candidate, and never replaces a confirmed one.
- Connects try the most recently confirmed candidate first, with a 5 s timeout per candidate.
- At most 4 peers per source IP.
- At most 256 peers. Eviction order: unconfirmed first, then the oldest seen. Pinned devices are never evicted.

**Replies:**
- A query gets a unicast announce to `sourceIP:replyPort`, after a random 0–250 ms delay.
- The reply goes from the sender socket whose subnet contains the source IP (the first socket otherwise).
- Limits: 1 reply per `(ip, replyPort)` per second, 50 per second globally.

**Fan-out:** announces go to the group and to each interface's directed broadcast address.

**When messages are sent:**
- **announce:** when the engine starts, when the name or port changes, and as a reply to a query.
- **query:** when a panel becomes visible; every 20 s while the §2.1 refresh rule holds; when the `Send Files…` quick pick opens; and once on a sender's `ECONNREFUSED`.
- **bye:** on deactivate, or when Discoverable is turned off.

**Peer list:**
- A peer not confirmed in the latest refresh is shown dimmed. It is removed after 60 s unseen, or at once on a valid `bye`.
- While no panel is visible, nothing is refreshed. The cached list shows dimmed until the next query.

**Connect by IP:**
- Input is an IPv4 address with an optional `:port` (default 41917).
- A unicast query goes to that address, and the reply adds the peer tagged "added by IP". The address is re-queried whenever the refresh rule runs.
- "Can't see someone?" shows the user's own IPv4 addresses.

**Network health hint (self-loopback):**
- When the engine announces, it checks whether its own multicast announce arrives at its own listener within 2 s. That is a single one-shot timer.
- If the announce never arrives, or sends fail with `EPERM`/`EHOSTUNREACH`/`ENETUNREACH`, the "Can't see someone?" section expands softly with platform hints:
  - **macOS:** "Allow Local Network access for <Editor> in System Settings › Privacy & Security › Local Network", plus the firewall.
  - **Windows:** "Allow <Editor> through Windows Defender Firewall for Private networks; set this Wi-Fi to Private."
- With no peers and healthy loopback, the panel says only "No one nearby yet."

## 7. Transfer protocol (TCP)

The leader listens on an ephemeral TCP port on `0.0.0.0` while named and discoverable.

### Framing and handshake

**Framing:** `[u32 BE length][body]`. The length is checked against the current state's limit *before* any allocation; over the limit, the connection is killed.

| State | Max body |
| --- | --- |
| handshake | 96 B |
| encrypted auth | 2 KiB |
| encrypted control | 4 MiB |
| encrypted data | 64 KiB + 17 |

**Handshake** (commit-reveal, SIGMA-style auth):

```
1. C→S commit : 0x01 ‖ 0x01 ‖ SHA-256("openfile/v1 commit" ‖ ephPubC ‖ nonceC)        (34 B)
2. S→C hello  : 0x02 ‖ 0x01 ‖ ephPubS(32) ‖ nonceS(32)                                (66 B)
3. C→S reveal : 0x03 ‖ 0x01 ‖ ephPubC(32) ‖ nonceC(32)                                (66 B)
   S verifies the commit (timingSafeEqual). Wrong type/version/commit → close.
   H   = SHA-256("openfile/v1 transcript" ‖ frame1 ‖ frame2 ‖ frame3)   (exact wire bytes incl. length prefixes)
   ss  = X25519(eph); reject all-zero ss
   k_c2s, k_s2c = HKDF-SHA256(ikm=ss, salt=H, info "openfile/v1 c2s" / "openfile/v1 s2c", 32 B each)
   SAS = HKDF-SHA256(ikm=ss, salt=H, info "openfile/v1 sas", 4 B) → u32 BE mod 1,000,000 → "482 913"
         (fixed by H alone, BEFORE identity keys are exchanged, so a relay cannot grind identity keys to steer it)
4. C→S auth (enc) {pk_c, sig_c, name, host, editor}   sig_c = Ed25519("openfile/v1 client auth" ‖ H ‖ pk_c)
5. S→C auth (enc) {pk_s, sig_s, name, host, editor}   sig_s = Ed25519("openfile/v1 server auth" ‖ H ‖ pk_c ‖ pk_s)
   C requires hash(pk_s) == the intended device id, else close with "Identity mismatch".
```

**Handshake rules:**
- `auth` is compact JSON with base64 fields, validated strictly.
- The first frame must arrive within 3 s, and the whole handshake must finish within 10 s.
- **Pre-auth slots:** 32 global and 4 per source IP. When full, evict the oldest pre-auth connection **from the busiest IP**.
- **Handshake rate limit** (counts every handshake that does not reach `offer` or `verifying`): at most 6 per minute per IP and 20 per minute globally. Over the limit, connections are closed on accept.
- **Residual risk:** this bounds a relay's invisible retries against an honest receiver to about 100 per 5-minute window. Each retry has a 10⁻⁶ chance of matching the code, so the residual is about 10⁻⁴ per attack, and the attack needs an active MITM on the LAN. Documented.

### AEAD

- AES-256-GCM, with a separate key per direction.
- **Nonce:** 4 zero bytes ‖ u64 BE counter, starting at 0 per direction. Abort before overflow.
- **AAD:** the 4-byte length header.
- **Body:** `u8 type ‖ payload`:
  - 1 = control (compact JSON)
  - 2 = file data
  - 3 = keepalive (empty)
- Any auth or decode failure closes the connection without details.

**Liveness after auth:**
- Each side sends a keepalive after 10 s without sending anything, as rescheduled one-shot timers that exist only while the connection is open.
- Either side aborts after 30 s without *receiving* any frame, in every post-auth state.
- Prompts and confirmations rely on keepalives, not on long idle timeouts.

**Clocks:** expiries use wall-clock deadlines and are re-checked on wake, together with monotonic time. A dead connection clears its prompt and its confirmation dialog at once.

### Session flow

After auth, the sender (C) and receiver (S) each know whether they have pinned the other.

1. **Sender verification**, only if C has not pinned S or S is flagged:
   - C sends `verifying {}`. S shows its banner: "Alex is connecting · code 482 913 — confirm the code on Alex's screen".
   - C shows "Does Sam's screen show **482 913**?" with [Doesn't match] [Yes].
   - Doesn't match → C sends `cancel` and the UI shows "Transfer cancelled: the code didn't match."
   - The confirmation times out after 5 min, which counts as `cancel`.
   - **No file metadata is sent before Yes.**
2. **`offer`** (C→S): {transferId (16 B b64), entries:[{path, kind:'file'|'dir', size}], totalBytes}. C sanitizes and deduplicates paths at every depth before sending (§7 Sender sources).
   - **S validates**, rejecting the whole offer as `invalid` and closing on any failure:
     - ≤ 10,000 entries.
     - Total path bytes, computed by S, ≤ 1 MiB.
     - Each path ≤ 1,024 bytes and ≤ 64 segments.
     - Each segment ≤ 240 UTF-8 bytes, already in sanitized form, well-formed Unicode (`isWellFormed`), and free of `\`, NUL, C0/C1, bidi and zero-width characters.
     - No segment is `''`, `.` or `..`, and there are no drive or absolute prefixes.
     - Sizes are integers ≥ 0, and `dir` sizes are 0.
     - The sum of sizes equals `totalBytes`, which is ≤ 2,000,000,000.
     - No duplicates after folding with `normalize('NFC').toUpperCase().toLowerCase()` (so ß/SS, ς/σ and ı/I collide). The sender and receiver share this fold.
     - No file/dir prefix conflicts.
   - **Bounds:** one pending request per device id, 2 per source IP, 5 global.
     - Prompts are shown one at a time as a queue, pinned devices first.
     - The cooldown (§1) and these bounds answer `busy`.
3. **S checks space and prompts:**
   - Free space via `fs.statfs` must be ≥ totalBytes + 10 MB. If `statfs` fails, treat the space as unknown and proceed.
   - The prompt expires 5 min after the offer arrives.
   - If S has not pinned C or C is flagged, the Accept button reads **"Accept · code matches"**, and the banner shows the code prominently. Otherwise the button is plain "Accept", and the banner and the native notification show **no code** (a small "known device" note instead).
   - Replies: `accept`, `decline`, `busy`, `expired` or `nospace`.
   - C waits up to 5 min + 15 s for the reply.
4. **Data:**
   - Files go in offer order, each as `type 2` frames totalling exactly its declared size, followed by `done {}`.
   - S aborts on extra bytes, on an early `done`, or on any frame after `done`.
   - Either side may send `cancel` or simply close.
5. **`complete`** (S→C): {delivered:[top-level names], failed:[{name, reason}]}, sent after placement. C reports success only on `complete`, and pinning (§5) happens then.

### Receiver writing and placement (`placer.ts`)

**Destination:** `openfile.saveLocation` or Downloads.
- **Downloads:**
  - **macOS:** `~/Downloads`.
  - **Windows:** `{374DE290-123F-4565-9164-39C4925E467B}` from `HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders`, read via `reg query` at accept time. Expand `%VAR%`. Fall back to `%USERPROFILE%\Downloads`.
  - **Linux:** `XDG_DOWNLOAD_DIR` from `${XDG_CONFIG_HOME:-~/.config}/user-dirs.dirs`, with `$HOME` expanded. Fall back to `~/Downloads`.
- **`saveLocation`:**
  - `~` is expanded.
  - A relative path, or one that is not writable, falls back to Downloads with a one-time warning.
  - The folder is created if missing.
  - `EPERM` (for example macOS privacy) is reported clearly.

**Temp directory:**
- Created with `fs.mkdtemp(<dest>/.openfile-)`. Inside it, an `.owner` file holds `{pid, hubId, started}`.
- Files are opened `'wx'`. Symlinks are never followed. Every resolved path must stay inside the temp dir.
- An `EEXIST` inside the temp dir (a sanitization collision) is handled softly: auto-suffix, and record the mapping in `complete`.
- **Windows path length:** before replying `accept`, the longest *temp* path and the longest *final* path must both be ≤ 250 characters. Otherwise fail early with a clear message.

**Marking:** before placement, mark the temp contents once.
- **macOS:** one `xattr -w -r com.apple.quarantine "0083;<hex unix time>;OpenFile;" <tempdir>` spawn.
- **Windows:** a `:Zone.Identifier` ADS (`[ZoneTransfer]\r\nZoneId=3\r\n`) per file.
- Marks survive link and rename. Marking failures are logged and do not fail the transfer.

**Placement** (under a leader-wide mutex), for each top-level entry:
- **Files:** `fs.link(tmp, dst)`, then `unlink(tmp)`.
  - On `EEXIST`, try the next suffix.
  - If `link` is unsupported, use `copyFile(COPYFILE_EXCL)` then `unlink`.
- **Directories:** reserve the name with `mkdir(dst)` (adding a suffix on `EEXIST`), then rename the children into it.
- **Windows:** retry `EPERM`/`EBUSY` 3× (100, 300, 900 ms).
- **Collision names:** `name (1).ext` using the last extension (`a.tar.gz` → `a.tar (1).gz`, `.bashrc` → `.bashrc (1)`), up to 999.
- Best effort per entry, with failures listed in `complete`.
- No fsync. Default file modes.

**Cleanup:**
- The temp dir is removed on cancel, failure or deactivate.
- Stale `.openfile-*` dirs in the destination are removed lazily at the next receive into it, never at activation, and only if `.owner`'s pid is dead (`process.kill(pid, 0)` throws `ESRCH`) or the dir is older than 24 h.

### Sender sources (`sources.ts`)

**Disk paths** (Choose files…, Explorer):
- The leader walks the paths asynchronously with `lstat`. It skips symlinks and special files (counting them) and includes empty dirs.
- It stops early beyond 10,000 entries or 2 GB.
- It sanitizes every segment with `paths.ts`, then dedupes at every depth with the collision-suffix rule.
- It reads with `createReadStream` in 64 KiB chunks and re-checks size and mtime before each file. Any mismatch aborts with "<file> changed while sending".

**Dropped items:**
- In the webview `drop` handler, `webkitGetAsEntry()` is called on every item **synchronously**, before any `await`. Directories are then read recursively with `createReader().readEntries()`, looping until it returns empty.
- The webview builds the entry list with sizes, and the stage message carries it (IPC header limit, §3.4).
- **Pull protocol:**
  - The engine sends `pull {seq, entryIndex, offset, maxBytes ≤ 1 MiB}`, with at most 4 outstanding.
  - The webview replies `chunk {seq, segments:[{entryIndex, offset, length}]}` plus a binary payload that is the concatenation of the segments.
  - A pull may continue into the following entries when the current one ends. Zero-byte files appear as segments with `length 0`.
  - The engine verifies that the segments are contiguous and in offer order.
  - A failed or short read aborts with "<name> changed or was deleted".
- The view is registered with `retainContextWhenHidden: true`. Pulls continue while the panel is hidden (spike-verified).

**Explorer drags:** dragging from the editor's own Explorer onto the panel does not deliver files. The panel shows the hint "Right-click files in the Explorer › Send with OpenFile…".

## 8. UI (the "schematic" design)

The OpenFile view container in the activity bar holds one webview view. It is an opaque, technical look: monospace type, red ink, dotted and dashed rules, square corners. The owner approved a mockup of it.

**Theming:** it follows the editor theme through the body classes, and each palette is a set of CSS custom properties in `panel.css` (`test/unit/p4/contrast.test.ts` reads them and checks WCAG AA, 4.5:1, for every text pair).

| Role | Dark (`vscode-dark`) | Light (`vscode-light`) |
| --- | --- | --- |
| background | `#0B0B0C` | `#FFFFFF` |
| cards | `#121214` | `#FFFFFF` |
| text | `#EDEDED` | `#161616` |
| secondary text | `#8A8A8E` | `#6E6E73` |
| red ink | `#FF453A` | `#D70015` |
| dim red (dotted rules) | `#7A2420` | `#F2B8B5` |
| background dot grid | `#2A1415` | `#F1D9D7` |

- **High contrast** (`vscode-high-contrast`, `vscode-high-contrast-light`) uses the editor's own variables (foreground, contrastBorder, focusBorder, button colours) with the same dotted and dashed structure, and no dot grid.
- Everything is opaque. The only gradients are the static dot grid (a `radial-gradient` at 12 px, drawn on `.pane::before`, never animated) and the dotted progress bar.
- **Type:** `var(--vscode-editor-font-family)`, falling back to `ui-monospace`, SF Mono, Menlo, Consolas.
- **Boxes** (cards, rows) have a 1 px dotted red border, an opaque card colour and square corners. The drop zone and the request banners have a 1.5 px dashed red border. Rows are separated by dotted dim-red rules.
- **Buttons** are uppercase: primary is a filled red square with background-coloured text (`ACCEPT · CODE MATCHES`), secondary a 1 px dotted red outline (`DECLINE`), and the per-person `SEND` a 1 px solid red outline with red text. Icon buttons are dotted squares.
- **Badges** have a dashed red border and red text: `NEW` (shown for a device that is not pinned; its title says "New device") and `⚠ NEW IDENTITY`.
- **People** are marked by a red dot, filled for a known (pinned) device and hollow for a new one. There are no avatars or initials.
- **Focus rings** are 2 px, in `focusBorder` (high contrast) or red.

**Layout**, top to bottom (every state keeps its own card; only the look changed):
- **Header:** `OPENFILE`, and on the right `● ONLINE`, `○ OFF` or `SEARCHING` with the spinner.
- **Alerts and cards** (standing warnings, notes, identity pending, coordination problem), each with Retry or Dismiss where it applies.
- **`01 YOU`:** name, `<ComputerName> · <editor>`, a pencil to rename, and the DISCOVERABLE switch (a small square outline, with a filled red square knob when on). Footnote: "Everyone on this Wi-Fi can see you and ask to send you files." When off: "OpenFile is off. Turn on Discoverable to see people nearby, send and receive files."
- **`02 INCOMING`:** shown only when there are request banners, connecting banners or a receive in progress.
- **`03 DROP`:** the drop zone, or the staged list.
- **`04 NEARBY · N`:** the schematic, then the list.
- **`05 RECENT`:** the last 20 transfers.
- **"Can't see someone?":** a disclosure with the user's own IPs, a Connect-by-IP field, and the health hints from §6.

States:
1. **Name card** (not named): "What should people call you?", an input, and Continue. The header reads `○ OFF`.
2. **Discoverable off:** `01 YOU` with the switch off, its footnote, and Recent. Nothing to share to.
3. **Identity pending or coordination problem:** a slim card explaining it, with a Retry button.
4. **Main:**
   - **Drop zone:** a red `⤒` glyph, "Drop files here", and "hold ⇧ Shift while dropping · choose files". VS Code and Cursor deliver a drop to a webview only while Shift is held; the `⇧` symbol is shown on macOS only, and "Shift" alone elsewhere. Below, a dimension line `|·····  2 GB · 10,000 ITEMS  ·····|`.
   - **Schematic:** an inline SVG above the list. A hollow red circle with a red centre dot, labelled "you", sits on the left. Up to 6 peers sit on the right, each joined to "you" by a dotted red curve (`stroke-dasharray`, round caps); beyond 6, the first 6 and a `+N` label. A peer node is filled if known and hollow if new. While a transfer to or from a peer is active its connector is solid and shows the percentage, which is written as text by the progress path (never by re-rendering). All colours come from CSS classes; names are escaped like everything else.
   - **Nearby list:** each row shows the dot, the name (+ `#a1f3` when names clash) with its badges (`NEW`, `⚠ NEW IDENTITY`, `added by IP`, a soft `was <old name>` note), `host · editor`, a `SEND` button, and a ⋯ menu (Forget device, fingerprint). Stale rows are dimmed (secondary colour, italic).
   - **Recent:** `↓` or `↑`, the name, and `· person · size` in secondary text, then the time and any status. Received ones have Reveal and Open icon buttons, looked up by history id.
5. **Staged:** items with name, size, and a remove ×, plus the total.
   - An over-limit total shows an inline error and disables Send.
   - Skipped symlinks are noted.
   - Clicking Send with nothing staged opens the file picker first.
6. **Sending** (in the peer's row):
   - A confirm-code block, for an unverified receiver: "Does Sam's screen show **482 913**?" [Doesn't match] [Yes].
   - Then "Waiting for Sam to accept… Code 482 913".
   - Then a dotted progress bar with bytes and ETA, and finally "Sent". A cancel × is available throughout.
7. **Incoming:**
   - **Connecting banner:** "Alex is connecting", with the code, shown while the sender verifies.
   - **Request banner:** the dot, name · device, a `NEW` or `⚠ NEW IDENTITY` badge when it applies, "wants to send you N items · size", the first 5 items plus "and N more", and any `⚠` warning text. A new or flagged device shows "Check their screen shows **482 913**" and `ACCEPT · CODE MATCHES`. A **known (pinned, not flagged) device shows no code at all**: a small "Known device · no code needed" note and a plain `ACCEPT`. Decline is always there.
   - **Status bar:** `$(bell) OpenFile request` with a warning background, in all windows while pending. Clicking it reveals the panel.
   - **Native notification**, if the panel is not visible in the target window: `Jordan (Mac mini · Cursor) wants to send you 2 items (312.6 MB). Code 482 913.` The code is appended only for new or flagged senders; for pinned senders the sentence ends after the size, and it offers [Accept] [Decline] [Details]. For unverified senders it offers only [Details] [Decline], because accepting requires comparing the code in the panel. Clicking a button after the request is resolved or expired shows "That request is no longer pending."
8. **Receiving:**
   - A progress row, and a status bar item `$(cloud-download) 62%` (`$(cloud-upload)` while sending) that exists only during transfers.
   - On completion, the notification from §1. If some items failed, they are listed.

Errors are short, human sentences:
- "Sam declined."
- "Sam is busy right now. Try again in a moment."
- "No response from Sam."
- "Sam isn't reachable. Are you both on the same Wi-Fi?"
- "Identity mismatch: this isn't the device you picked."
- "Transfer cancelled: the code didn't match."

**Commands:**
- `OpenFile: Open` (focus).
- `OpenFile: Send Files…`: an open dialog, then a quick pick of people that is live-populated by one query.
- `OpenFile: Change Name`.
- `OpenFile: Toggle Discoverable`.
- `OpenFile: Connect by IP…`.
- Explorer context menu **Send with OpenFile…** (`when: resourceScheme == file`, multi-select).
- Every command explains, and offers a fix, when OpenFile is unnamed, off, or the identity is pending.

**Settings:**
- `openfile.discoverable`: boolean, default `true`, scope `application`.
- `openfile.saveLocation`: string, default `""` (Downloads), scope `application`, `ignoreSync: true` (confirmed supported by VS Code's configuration schema).

**Webview security:**
- **CSP:** `default-src 'none'; style-src ${cspSource}; script-src 'nonce-…'; img-src ${cspSource} data:; font-src ${cspSource}`. There are no inline `style=` attributes; dynamic values are set via CSSOM.
- `localResourceRoots` is restricted to `dist/media`.
- Every webview message is validated. The webview can never supply a filesystem path.
- **Test hook:** when the extension runs in test mode (env `OPENFILE_TEST=1`), the webview answers a `snapshot` request with a structured description of what it renders. Cursor's production build refuses CDP, so integration tests use this hook there.

## 9. Security checklist (validation must test each)

- **MITM:**
  - A relay that swaps ephemeral keys fails auth.
  - A key that differs from the discovered one is rejected.
  - Both SAS values differ under a relay.
  - A relay grinding nonces cannot steer the SAS, because of the commit.
  - A relay grinding its identity key cannot steer the SAS, because the SAS is fixed before identities are exchanged.
  - Repeated invisible handshakes are rate-limited (§7).
  - An all-zero shared secret is rejected.
- **Verification flow:**
  - No `offer` is sent before the sender's Yes when verification is required.
  - A receiver cannot pin an unverified sender without "Accept · code matches".
  - Re-trust removes the old pin.
- **Frames:** tampered, replayed, reordered, truncated or counter-reused frames close the connection, and the temp dir is removed.
- **Offer validation:** every rule in §7 has a negative test, including traversal (`../x`, `/etc/x`, `C:\x`, `a/../../b`, `a\b`) and extra bytes beyond the declared size.
- **Placement:**
  - Nothing is written before Accept, and decline or expiry writes nothing.
  - No clobbering, including with concurrent receives.
  - Stale-dir cleanup never deletes a live transfer.
- **DoS:**
  - Pre-auth floods (busiest-IP eviction), slowloris, the handshake rate limit, request spam, the queue and the cooldown.
  - Discovery intake limits, per-IP peer caps, and reply limits.
- **Discovery spoofing:**
  - Forged, unsigned, replayed (older `ts`) and oversized packets are ignored.
  - Unsolicited announces cannot displace a confirmed address.
- **IPC:**
  - A wrong token fails, and a squatter never learns the token.
  - Symlinked or foreign-owned directories are refused.
  - A race of 3 or more processes yields exactly one leader.
  - Standalone fallback never duplicates a device id.
- **Webview:** cannot make the extension read arbitrary paths. Open is editor-only. Reveal goes by history id.
- **Marks:** quarantine and MOTW are applied before files appear in the destination.

## 10. Testing

**Unit** (mocha in plain Node, CI on ubuntu, macos and windows):
- Everything in `core/` and `hub/`.
- Known-answer vectors: H layout, HKDF outputs, nonce layout, signing inputs, SAS.
- Python interop (`test/interop`, ubuntu CI): an independent handshake and frame codec talking to the Node implementation.
- Property and fuzz tests for framing, validators and paths.
- Loopback end-to-end transfers covering files, folders, empty files, the 2 GB boundary (via validation), cancel and cleanup, concurrent collisions, both verification flows, and the full §9 checklist.
- Hub election and failover with 3+ child processes, plus mutual auth. Windows pipes run on the Windows runner.
- Timer audit with the fake scheduler, plus a source scan for banned global timers.
- Tests never use the real port 41917. Sockets and ports are injected.

**Integration** (real editors; run locally on macOS, and in CI on ubuntu, macos and windows, see "Running the editor suites"):
- **Editors:** VS Code latest, VS Code 1.90.0 (downloaded by test-electron), and Cursor.
- **Coverage:**
  - Activation and commands.
  - Every webview state, through the snapshot hook in all editors, plus CDP DOM checks in VS Code.
  - Onboarding.
  - **Drag and drop:** automated in VS Code with the spike-proven CDP recipe. Attach to the webview's own `iframe` target (URL `vscode-webview://…`) with `flatten:true`, then send `Input.dispatchDragEvent` for dragEnter, dragOver ×2 and drop, with `files:[abs paths]` at iframe-local coordinates. It is manual in Cursor.
  - End-to-end send and receive with the headless peer (`test/peer`).
  - Multi-window: 3 windows, one leader, and failover.
- **Idle CPU budget:**
  - Setup: a separate baseline run without OpenFile, plus a run with OpenFile. Discard a 10 s warm-up, then take the median of 3 × 10 s windows.
  - Extension host: measured with `process.cpuUsage()`. Webview renderer: CDP `Performance.getMetrics` TaskDuration on the webview target, VS Code only.
  - **Panel hidden:** OpenFile adds less than 20 ms of extension-host time per 10 s and no renderer work.
  - **Panel visible and idle:** less than 50 ms per 10 s each, measured over a window that includes one discovery refresh.
  - Repeat with 3 windows and with peers present.
  - These budgets are asserted by the e2e suite `cpu` (`OPENFILE_E2E_SLOW=1`): median of 3 per scenario, with the stub-extension baseline reported next to the numbers. Host budgets: hidden < 20 ms and visible < 50 ms per 10 s (visible also over 20 s windows that include a refresh). Renderer `TaskDuration` budgets (CDP editors only): hidden < 5 ms and visible < 20 ms per 10 s.

**Running the editor suites** (all of them use temp profiles and a free `OPENFILE_DISCOVERY_PORT`, never 41917, and point `openfile.saveLocation` at a temp dir):
- **In-editor suite** (`test/integration`, runs inside the extension host with the headless peer): `npm run test:integration`. The run fails if the editor ran no test.
- **Node-side e2e suites** (`test/e2e`): `npm run test:e2e` compiles and drives a real editor from plain Node through a tiny harness extension (HTTP command server on 127.0.0.1) and, where the editor offers it, CDP. Suites: `boot`, `commands`, `drop`, `flows`, `multiwindow`, `runner`, `themes`, `ui`, plus the slow `cpu` and `expiry` (5 minutes), which run only with `OPENFILE_E2E_SLOW=1`. `npm run test:e2e -- ui drop` runs the named suites. The run prints a summary line and every skip with its reason, and exits non-zero if a test failed or none ran. Screenshots and `cpu-results.json` go to `out/e2e` (`OPENFILE_E2E_OUT`).
- **Choosing the editor**, for both runners: `OPENFILE_EDITOR=<real binary>` (`OPENFILE_VAL_EXE` is an alias), else `OPENFILE_VSCODE_VERSION=<version|stable>` (downloaded into `.vscode-test`), else an installed VS Code, else the latest stable is downloaded. A command-line launcher script (`bin/code`, `bin/cursor`, `code.cmd`) returns before the editor runs anything: on macOS one inside `<Name>.app` is resolved to `Contents/MacOS/<Name>`, anywhere else it is refused (exit 2). Cursor: `/Applications/Cursor.app/Contents/MacOS/Cursor`.
- **Skips, always with a printed reason:** suites that need CDP (`ui`, `themes`, `drop`, and the renderer budgets) on editors without it (Cursor); the slow suites without `OPENFILE_E2E_SLOW=1`; the Cursor wrapper test off macOS. The e2e peers never need multicast: they are loopback engines that the editor learns by Connect by IP (`127.0.0.1:<port>`), so a runner without multicast behaves the same. The runner prints whether multicast loopback works, for information only.
- **CI commands** (`.github/workflows/ci.yml` runs these; one job per OS, `npm ci` first, Node 20 or later: the editor jobs use Node 22, which `@vscode/test-electron` needs):
  - ubuntu-latest: `xvfb-run -a npm run test:integration`, then `xvfb-run -a npm run test:e2e`.
  - macos-latest and windows-latest: `npm run test:integration`, then `npm run test:e2e`.
  - Set `OPENFILE_VSCODE_VERSION=stable` on all three, so VS Code is downloaded and cached (`.vscode-test`) rather than looked up. CI also runs the in-editor suite with `OPENFILE_VSCODE_VERSION=1.90.0` (the minimum supported version). The slow suites are not in CI; run them locally before a release: `OPENFILE_E2E_SLOW=1 npm run test:e2e`. CI uploads `out/e2e` as an artifact when a run fails.

**Manual (owner):**
- Two real machines on one Wi-Fi.
- Drag and drop from Finder and Explorer in both editors (Cursor is manual).
- macOS Local Network and firewall prompts.

## 11. Packaging and release

- TypeScript; esbuild bundles `dist/extension.js` and `dist/media/panel.{js,css}`. **No runtime npm dependencies.** `@types/vscode` is pinned to `1.90.0`.
- `package.json` mirrors Stonks: publisher `venkateshkamat`, MIT, `media/icon.png` (generated by `scripts/make-icon.js`), `media/activity.svg`, a `files` allow-list, and a gallery banner.
- `scripts/check-release.js`: the tag must match the version, `package.json` must declare no runtime dependencies, `CHANGELOG.md` must have an entry for the version (dated or `Unreleased`), and the .vsix contents are checked against an exact allow-list (adapted from Stonks): `package.json`, README, CHANGELOG, LICENSE, `dist/extension.js`, `dist/media/panel.{js,css}`, `media/icon.png`, `media/activity.svg`, plus the files vsce generates. `npm run check-release` builds a .vsix and checks it. The README screenshots (`media/screenshots`, made by `scripts/screenshots.js`) are not in the allow-list and stay out of the .vsix.
- `.github/workflows/ci.yml`, on pull requests and pushes to `main`: compile, unit tests and Python interop (job `unit`), the in-editor and e2e suites (job `editors`), and the packaging check (job `package`), on ubuntu, macos and windows where an OS matrix applies.
- `.github/workflows/publish.yml`: Stonks-equivalent. A published release (pre-releases are skipped) runs the Marketplace publish (`VSCE_PAT`) and the Open VSX publish (`OVSX_PAT`) with `--skip-duplicate`, then attaches the .vsix. The .vsix is packaged once and the same file is published and attached. **The `openfile` repo needs both secrets.**

## 12. Spike results (2026-12-13; VS Code 1.148, Cursor 3.33 / 1.147)

1. **Hidden retained webview servicing.** Hidden or collapsed `retainContextWhenHidden` WebviewViews keep receiving `postMessage` and answering `Blob.slice().arrayBuffer()` pulls.
   - Speeds over a 64 MiB pull (1 MiB chunks, 4 outstanding):
     - Visible: 366–496 MB/s.
     - Hidden: 277–496 MB/s, with no stall, including after 25 s hidden.
   - Inside the webview, `document.hidden` and `visibilityState` **never change**, so visibility must come from the extension.
   - Not tested: OS-level occlusion or minimizing.
2. **CDP drag-and-drop.**
   - **VS Code:** works for files and folders through the webview's `iframe` target (recipe in §10). Page-level dispatch does not deliver drops.
   - **Cursor:** the production build rejects `--remote-debugging-port`/`--remote-debugging-pipe`, so there is no CDP and no automated drop.
