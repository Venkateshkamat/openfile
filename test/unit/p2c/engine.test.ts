// Engine unit tests on fakes (FakeScheduler, fake discovery sockets, in-memory secrets).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { Identity } from '../../../src/core/keys';
import { shortFingerprint } from '../../../src/core/keys';
import { STATE_FILE } from '../../../src/core/store';
import { announce, bye, decode, lastQueryQn, remote, sentOfKind } from '../p2a/fakes';
import { cleanup, makeTmp, makeTree, sleep } from './helpers';
import { MemSecrets, makeRig, rawSend, until, type Rig } from './rig';

const rigs: Rig[] = [];
async function rig(o: Parameters<typeof makeRig>[0] = {}): Promise<Rig> {
  const r = await makeRig(o);
  rigs.push(r);
  return r;
}
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.engine.stop().catch(() => undefined);
  await cleanup();
});

const announcesOf = (r: Rig): Array<{ name: string; tcpPort: number }> =>
  sentOfKind(r.net.allSent(), 'announce').map((s) => {
    const p = decode(s);
    return p.kind === 'announce' ? { name: p.name, tcpPort: p.tcpPort } : { name: '', tcpPort: 0 };
  });

function tcpOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    s.once('connect', () => (s.destroy(), resolve(true)));
    s.once('error', () => resolve(false));
  });
}

describe('p2c engine: a name is required before anything goes on the network (spec §1)', () => {
  it('unnamed: no sockets, no announce, no TCP server; the snapshot asks for onboarding', async () => {
    const r = await rig();
    const s = r.api.getSnapshot();
    assert.equal(s.phase, 'running');
    assert.equal(s.onboardingNeeded, true);
    assert.equal(s.online, false);
    assert.equal(s.offlineReason, 'unnamed');
    assert.equal(r.net.sockets.length, 0);
    assert.equal(r.engine.tcpPort, undefined);
    assert.equal(r.engine.debug().online, false);
  });

  it('naming it starts the server and discovery, and announces that name', async () => {
    const r = await rig();
    assert.deepEqual(await r.api.setName('  Sam  '), { ok: true });
    const s = r.api.getSnapshot();
    assert.equal(s.online, true);
    assert.equal(s.self.name, 'Sam');
    assert.equal(s.self.label, 'Rig-Mac · VS Code');
    assert.equal(s.discovery.state, 'running');
    assert.ok(r.net.sockets.length > 0);
    const ann = announcesOf(r);
    assert.ok(ann.length > 0);
    assert.ok(ann.every((a) => a.name === 'Sam' && a.tcpPort === r.engine.tcpPort));
    assert.equal(await tcpOpen(r.engine.tcpPort!), true);
    // persisted
    const state = JSON.parse(fs.readFileSync(path.join(r.dir, 'state', STATE_FILE), 'utf8'));
    assert.equal(state.name, 'Sam');
    assert.equal(state.keyStore, 'secret');
  });

  it('a rename re-announces without restarting the server', async () => {
    const r = await rig();
    await r.api.setName('Sam');
    const port = r.engine.tcpPort;
    r.net.clearSent();
    await r.api.setName('Samantha');
    assert.equal(r.engine.tcpPort, port);
    assert.ok(announcesOf(r).some((a) => a.name === 'Samantha'));
  });

  it('rejects an empty or invisible name; strips controls; caps at 32 characters', async () => {
    const r = await rig();
    for (const bad of ['', '   ', '​‮', 42 as unknown as string]) {
      const x = await r.api.setName(bad);
      assert.equal(x.ok, false, JSON.stringify(bad));
      assert.equal((x as { code: string }).code, 'invalid-name');
    }
    assert.equal(r.net.sockets.length, 0);
    await r.api.setName('A\u0007B‮C'.padEnd(80, 'x'));
    const n = r.api.getSnapshot().self.name!;
    assert.equal(n.length, 32);
    assert.ok(n.startsWith('ABC'));
  });

  it('an unnamed profile that restarts stays unnamed and silent', async () => {
    const dir = makeTmp('ofrig');
    const r1 = await rig({ dir });
    await r1.engine.stop();
    const r2 = await rig({ dir, secrets: r1.secrets });
    assert.equal(r2.api.getSnapshot().onboardingNeeded, true);
    assert.equal(r2.net.sockets.length, 0);
  });
});

describe('p2c engine: first run is shown once, in one window (spec §1)', () => {
  it('goes to the most recently focused window, once, and never again after a restart', async () => {
    const dir = makeTmp('ofrig');
    const r = await rig({ dir, start: false });
    const w2 = r.engine.window('window-0002');
    w2.onFocus();
    await r.engine.start();
    const first = r.notices.filter((n) => n.kind === 'first-run');
    assert.equal(first.length, 1);
    assert.equal((first[0] as { windowId: string }).windowId, 'window-0002');
    // more focus / windows: still once
    r.api.onFocus();
    r.engine.window('window-0003').onFocus();
    assert.equal(r.notices.filter((n) => n.kind === 'first-run').length, 1);
    await r.engine.stop();
    const r2 = await rig({ dir, secrets: r.secrets });
    assert.equal(r2.notices.filter((n) => n.kind === 'first-run').length, 0);
  });

  it('is not shown when the profile already has a name', async () => {
    const r = await rig({ state: { name: 'Sam' } });
    assert.equal(r.notices.filter((n) => n.kind === 'first-run').length, 0);
    assert.equal(r.api.getSnapshot().online, true);
  });
});

describe('p2c engine: Discoverable off means fully off (spec §1)', () => {
  it('off at start: no sockets at all and no TCP listener', async () => {
    const r = await rig({ state: { name: 'Sam' }, settings: { discoverable: false } });
    const s = r.api.getSnapshot();
    assert.equal(s.online, false);
    assert.equal(s.offlineReason, 'discoverable-off');
    assert.equal(r.net.sockets.length, 0);
    assert.equal(r.engine.tcpPort, undefined);
    assert.deepEqual(s.peers, []);
    const c = await r.api.connectByIp('192.168.1.5');
    assert.equal(c.ok, false);
    assert.equal((c as { code: string }).code, 'not-online');
    const sent = await r.api.send('a'.repeat(32), { kind: 'paths', paths: ['/x'] });
    assert.equal(sent.ok, false);
  });

  it('turning it on and off at runtime: bye on the wire, sockets closed, server closed, peers cleared', async () => {
    const r = await rig({ state: { name: 'Sam' }, settings: { discoverable: false } });
    assert.deepEqual(await r.api.setDiscoverable(true), { ok: true });
    assert.equal(r.settings.discoverable, true);
    const port = r.engine.tcpPort!;
    assert.equal(await tcpOpen(port), true);
    const rem = remote('Alex');
    r.net.deliver(announce(rem, { ts: r.sched.now() }), '192.168.1.40');
    assert.equal(r.api.getSnapshot().peers.length, 1);
    r.net.clearSent();

    assert.deepEqual(await r.api.setDiscoverable(false), { ok: true });
    assert.equal(r.settings.discoverable, false);
    assert.ok(sentOfKind(r.net.allSent(), 'bye').length > 0, 'a bye was sent');
    assert.ok(r.net.sockets.every((s) => s.closed), 'every socket is closed');
    assert.equal(await tcpOpen(port), false, 'nothing listens any more');
    assert.equal(r.engine.tcpPort, undefined);
    const s = r.api.getSnapshot();
    assert.equal(s.online, false);
    assert.deepEqual(s.peers, []);
    assert.equal(s.offlineReason, 'discoverable-off');
    assert.equal(s.discovery.state, 'stopped');

    // back on: a NEW server (new port is allowed), announced again
    r.net.clearSent();
    await r.api.setDiscoverable(true);
    assert.equal(await tcpOpen(r.engine.tcpPort!), true);
    assert.ok(announcesOf(r).length > 0);
  });

  it('a change made elsewhere (the configuration UI) is picked up by settingsChanged()', async () => {
    const r = await rig({ state: { name: 'Sam' } });
    assert.equal(r.api.getSnapshot().online, true);
    r.settings.discoverable = false;
    r.engine.settingsChanged();
    await until(() => !r.engine.debug().online, 'offline');
    assert.ok(r.net.sockets.every((s) => s.closed));
    r.settings.discoverable = true;
    r.engine.settingsChanged();
    await until(() => r.engine.debug().online, 'online');
  });

  it('turning it off cancels transfers in flight and withdraws prompts', async () => {
    const r = await rig({ state: { name: 'Sam' } });
    r.api.onFocus();
    const src = makeTmp('ofsrc');
    makeTree(src, { 'a.txt': 'x' });
    const { handle } = await rawSend(r.engine, [path.join(src, 'a.txt')]);
    await until(() => r.api.getSnapshot().prompts[0], 'prompt');
    await r.api.setDiscoverable(false);
    const res = await handle.result;
    assert.notEqual(res.status, 'delivered');
    assert.equal(r.api.getSnapshot().prompts.length, 0);
    assert.equal(fs.existsSync(r.downloads) ? fs.readdirSync(r.downloads).filter((n) => !n.startsWith('.')).length : 0, 0);
  });
});

describe('p2c engine: key states (spec §3.6)', () => {
  it('pending on a SecretStorage timeout: stays offline, Retry (and focus) brings it online', async () => {
    const secrets = new MemSecrets();
    secrets.mode = 'hang';
    const r = await rig({ state: { name: 'Sam' }, secrets, start: false });
    const p = r.engine.start();
    await sleep(30);
    r.sched.advance(5000);
    await p;
    let s = r.api.getSnapshot();
    assert.equal(s.key.state, 'pending');
    assert.equal(s.online, false);
    assert.equal(s.offlineReason, 'key-pending');
    assert.equal(r.net.sockets.length, 0);
    // still hanging: a retry stays pending
    const t = r.api.retry();
    await sleep(30);
    r.sched.advance(5000);
    const x = await t;
    assert.equal(x.ok, false);
    // the keychain wakes up: focus retries by itself
    secrets.mode = 'ok';
    r.api.onFocus();
    await until(() => r.engine.debug().online, 'online after focus retry');
    s = r.api.getSnapshot();
    assert.equal(s.key.state, 'ready');
    assert.equal(s.offlineReason, undefined);
  });

  it('a regenerated identity raises a warning once', async () => {
    const r = await rig({ state: { name: 'Sam', keyStore: 'secret' } }); // recorded in SecretStorage, but it is empty
    const w = r.notices.filter((n) => n.kind === 'warning' && n.code === 'key-regenerated');
    assert.equal(w.length, 1);
    assert.equal(r.api.getSnapshot().online, true);
  });

  it('a definitive SecretStorage error falls back to a key file with a one-time warning', async () => {
    const secrets = new MemSecrets();
    secrets.mode = 'error';
    const r = await rig({ state: { name: 'Sam' }, secrets });
    assert.equal(r.notices.filter((n) => n.kind === 'warning' && n.code === 'key-file').length, 1);
    const s = r.api.getSnapshot();
    assert.equal(s.key.state, 'ready');
    assert.equal(s.key.store, 'file');
    assert.equal(s.online, true);
    assert.ok(fs.existsSync(path.join(r.dir, 'state', 'openfile.key.righub')));
  });

  it('a corrupt stored key fails (never overwritten) and is reported', async () => {
    const secrets = new MemSecrets();
    secrets.map.set('openfile.key.righub', 'not a key');
    const r = await rig({ state: { name: 'Sam' }, secrets });
    const s = r.api.getSnapshot();
    assert.equal(s.key.state, 'failed');
    assert.equal(s.offlineReason, 'key-failed');
    assert.equal(r.net.sockets.length, 0);
    assert.equal(secrets.map.get('openfile.key.righub'), 'not a key');
  });
});

describe('p2c engine: state', () => {
  it('an unreadable state.json is recovered with a warning', async () => {
    const dir = makeTmp('ofrig');
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'state', STATE_FILE), '{ not json');
    const r = await rig({ dir });
    assert.equal(r.notices.filter((n) => n.kind === 'warning' && n.code === 'state-recovered').length, 1);
    assert.equal(r.api.getSnapshot().onboardingNeeded, true);
  });

  it('a state directory that cannot be read puts the engine in state-error, offline', async () => {
    const dir = makeTmp('ofrig');
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'state', STATE_FILE)); // a directory where the file should be: EISDIR
    const r = await rig({ dir });
    const s = r.api.getSnapshot();
    assert.equal(s.offlineReason, 'state-error');
    assert.ok(s.problem);
    assert.equal(r.net.sockets.length, 0);
    const x = await r.api.setName('Sam');
    assert.equal(x.ok, false);
  });
});

describe('p2c engine: peers view model (spec §5, §6)', () => {
  it('merges pins and badges, labels clashing names with fingerprints, dims stale peers only once the round settled', async () => {
    const known = remote('Alex', { host: 'Alex-host' });
    const imposter = remote('Alex', { host: 'Alex-host' }); // same (name, host), different key
    const twin1 = remote('Jo', { host: 'Jo-a' });
    const twin2 = remote('jo', { host: 'Jo-b' });
    const r = await rig({
      state: {
        name: 'Sam',
        pinned: [{ id: known.id.deviceId, name: 'Alex', host: 'Alex-host', editor: 'Cursor', firstSeen: 1, lastSeen: 2 }],
      },
    });
    const ip = (n: number): string => `192.168.1.${40 + n}`;
    r.net.deliver(announce(imposter, { ts: r.sched.now() }), ip(1));
    r.net.deliver(announce(twin1, { ts: r.sched.now() }), ip(2));
    r.net.deliver(announce(twin2, { ts: r.sched.now() }), ip(3));
    // the pinned one answers a query: confirmed
    r.api.setPanelVisible(true, true);
    await sleep(30);
    r.net.deliver(announce(known, { ts: r.sched.now(), qn: lastQueryQn(r) }), ip(4));
    let s = r.api.getSnapshot();
    const by = (id: Identity): (typeof s.peers)[number] => s.peers.find((p) => p.id === id.deviceId)!;
    assert.equal(by(known.id).trust, 'pinned');
    assert.equal(by(known.id).badge, undefined);
    assert.equal(by(imposter.id).trust, 'flagged');
    assert.equal(by(imposter.id).badge, '⚠ New identity');
    assert.equal(by(twin1.id).badge, 'New device');
    // the two "Jo"s (case-insensitive) get fingerprints; the Alexes do not clash with each other here? they do (same name)
    assert.equal(by(twin1.id).label, `Jo ${shortFingerprint(twin1.id.deviceId)}`);
    assert.equal(by(twin2.id).label, `jo ${shortFingerprint(twin2.id.deviceId)}`);
    assert.equal(by(known.id).label, `Alex ${shortFingerprint(known.id.deviceId)}`);
    assert.equal(by(known.id).fingerprint, shortFingerprint(known.id.deviceId));
    // inside the reply window nothing is dimmed yet...
    assert.equal(s.discovery.roundSettled, false);
    assert.ok(s.peers.every((p) => !p.stale));
    // ...after it settles, those that did not answer are dimmed and the one that did is not
    r.sched.advance(1600);
    s = r.api.getSnapshot();
    assert.equal(s.discovery.roundSettled, true);
    assert.equal(by(known.id).stale, false);
    assert.equal(by(imposter.id).stale, true);
    assert.equal(by(twin1.id).stale, true);
    r.api.setPanelVisible(false, false);
  });

  it('Connect by IP: the answering peer is tagged "added by IP"; bad input is refused with a sentence', async () => {
    const r = await rig({ state: { name: 'Sam' } });
    for (const bad of ['', 'nope', '999.1.1.1', '10.0.0.1:99999', '224.0.0.1']) {
      const x = await r.api.connectByIp(bad);
      assert.equal(x.ok, false, bad);
      assert.equal((x as { code: string }).code, 'invalid-address');
    }
    const x = await r.api.connectByIp('192.168.1.77:41917');
    assert.deepEqual(x, { ok: true, ip: '192.168.1.77', port: 41917 });
    const rem = remote('Pat');
    r.net.deliver(announce(rem, { ts: r.sched.now(), qn: lastQueryQn(r) }), '192.168.1.77');
    const p = r.api.getSnapshot().peers.find((q) => q.id === rem.id.deviceId)!;
    assert.equal(p.addedByIp, true);
    assert.deepEqual(r.api.getSnapshot().discovery.manual, [{ ip: '192.168.1.77', port: 41917 }]);
  });

  it('own addresses are listed for "Can\'t see someone?" and a bye removes a peer at once', async () => {
    const r = await rig({ state: { name: 'Sam' } });
    const rem = remote('Alex');
    r.net.deliver(announce(rem, { ts: 1_700_000_000_000 }), '192.168.1.50');
    assert.equal(r.api.getSnapshot().peers.length, 1);
    r.net.deliver(bye(rem, 1_700_000_000_001), '192.168.1.50');
    assert.equal(r.api.getSnapshot().peers.length, 0);
    r.api.setPanelVisible(true, true);
    assert.deepEqual(r.api.getSnapshot().discovery.ownIps, ['192.168.1.10']);
    r.api.setPanelVisible(false, false);
  });

  it('forgetDevice removes the pin; unknown ids are reported', async () => {
    const known = remote('Alex');
    const r = await rig({
      state: { name: 'Sam', pinned: [{ id: known.id.deviceId, name: 'Alex', host: 'Alex-host', editor: 'Cursor', firstSeen: 1, lastSeen: 2 }] },
    });
    r.net.deliver(announce(known, { ts: r.sched.now() }), '192.168.1.50');
    assert.equal(r.api.getSnapshot().peers[0]!.trust, 'pinned');
    assert.deepEqual(await r.api.forgetDevice(known.id.deviceId), { ok: true });
    assert.equal(r.api.getSnapshot().peers[0]!.trust, 'new');
    assert.equal((await r.api.forgetDevice(known.id.deviceId)).ok, false);
    assert.equal((await r.api.forgetDevice('nope')).ok, false);
    await r.engine.stop();
    const state = JSON.parse(fs.readFileSync(path.join(r.dir, 'state', STATE_FILE), 'utf8'));
    assert.deepEqual(state.pinned, []);
  });
});
