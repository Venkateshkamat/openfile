// EngineController role changes on a scripted hub, and the headless peer CLI.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { Engine } from '../../../src/core/engine';
import { RealScheduler } from '../../../src/core/scheduler';
import { EngineController, engineStorageDir } from '../../../src/core/rpc';
import type { HubHandle, HubState, RoleChange } from '../../../src/hub/election';
import { FileSecrets, parseArgs, policyFromArgs } from '../../peer/peer';
import { cleanup, fakeExec, makeTmp, makeTree, readTree, sha } from './helpers';
import { until } from './rig';
import { LOOPBACK } from './cluster';

class FakeHub {
  role: HubState = 'electing';
  hubId = 'basehub0001';
  baseHubId = 'basehub0001';
  link = undefined;
  roleL = new Set<(e: RoleChange) => void>();
  verifies = 0;
  retries = 0;
  onRole(l: (e: RoleChange) => void) {
    this.roleL.add(l);
    return { dispose: () => void this.roleL.delete(l) };
  }
  onClient() {
    return { dispose: () => undefined };
  }
  async verify() {
    this.verifies++;
    return this.role;
  }
  async retry() {
    this.retries++;
    return this.role;
  }
  set(role: HubState, hubId = this.baseHubId): void {
    const previous = this.role;
    this.role = role;
    this.hubId = hubId;
    for (const l of [...this.roleL]) l({ role, previous, hubId, reason: 'test' });
  }
}

let stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s().catch(() => undefined);
  await cleanup();
});

describe('p2c controller: role changes rebuild cleanly', function () {
  this.timeout(20_000);

  it('standalone runs its own engine (own key, own state dir, name seeded read-only), then leader replaces it', async () => {
    const root = makeTmp('ofctl');
    const storage = path.join(root, 'storage');
    const secrets = path.join(root, 'secrets');
    fs.mkdirSync(storage, { recursive: true });
    fs.writeFileSync(path.join(storage, 'state.json'), JSON.stringify({ v: 1, name: 'Lead', firstRunShown: true, keyStore: null, pinned: [], history: [] }));
    const baseBefore = fs.readFileSync(path.join(storage, 'state.json'), 'utf8');
    const hub = new FakeHub();
    const created: Engine[] = [];
    const ctl = new EngineController({
      hub: hub as unknown as HubHandle,
      globalStoragePath: storage,
      windowId: 'window-ctl-01',
      createEngine: (ctx) => {
        const e = new Engine({
          hubId: ctx.hubId,
          storageDir: ctx.storageDir,
          scheduler: new RealScheduler(false),
          secrets: new FileSecrets(secrets),
          settings: { get: () => ({ discoverable: true, saveLocation: path.join(root, 'recv') }) },
          editor: 'Cursor',
          platform: { homedir: () => root, env: {}, exec: fakeExec() },
          discovery: { networkInterfaces: LOOPBACK },
          limits: undefined,
          transfer: { host: '127.0.0.1' },
          link: ctx.link,
          initialName: ctx.initialName,
        });
        created.push(e);
        return e;
      },
    });
    stops.push(() => ctl.stop());
    // placeholder while electing
    assert.equal(ctl.getSnapshot().link.status, 'connecting');
    assert.equal((await ctl.setName('x')).ok, false);
    ctl.start();
    hub.set('standalone', 'basehub0001-sabcd1234');
    await ctl.settled();
    await until(() => ctl.getSnapshot().phase === 'running' && ctl.getSnapshot().online, 'standalone online');
    const s1 = ctl.getSnapshot();
    assert.equal(s1.link.role, 'standalone');
    assert.equal(s1.link.coordinationProblem, true);
    assert.equal(s1.self.name, 'Lead', 'seeded from the leader state');
    assert.ok(fs.existsSync(path.join(engineStorageDir(storage, 'standalone', 'basehub0001-sabcd1234'), 'state.json')));
    assert.equal(fs.readFileSync(path.join(storage, 'state.json'), 'utf8'), baseBefore, 'the leader state was only read');
    const standaloneId = s1.self.id;
    const port = ctl.engine!.tcpPort!;

    // the user retries coordination: the hub is asked
    await ctl.retry();
    assert.equal(hub.retries, 1);
    ctl.onFocus();
    ctl.setPanelVisible(true, true);
    assert.ok(hub.verifies >= 1);

    // standalone -> electing -> leader: the old engine is fully stopped first; a new one (the real id) starts
    hub.set('electing');
    assert.equal(ctl.role, 'electing');
    assert.equal(ctl.getSnapshot().link.status, 'connecting');
    hub.set('leader', 'basehub0001');
    await ctl.settled();
    await until(() => ctl.getSnapshot().online && ctl.role === 'leader', 'leader online');
    assert.equal(created.length, 2);
    const s2 = ctl.getSnapshot();
    assert.equal(s2.link.role, 'leader');
    assert.equal(s2.link.coordinationProblem, false);
    assert.notEqual(s2.self.id, standaloneId, 'a standalone window never shares the leader key');
    assert.equal(s2.self.name, 'Lead');
    await new Promise<void>((resolve) => {
      const sock = require('node:net').connect({ host: '127.0.0.1', port }, () => (sock.destroy(), resolve()));
      sock.on('error', () => resolve());
    }); // (the old port may be reused by chance: just make sure nothing crashes)
    // panel state was replayed onto the new backing
    assert.equal(ctl.getSnapshot().discovery.refreshActive, true);
    await ctl.stop();
  });
});

describe('p2c peer: argument parsing and the CLI', function () {
  this.timeout(30_000);

  it('parses flags and env, and maps --auto to a policy', () => {
    const a = parseArgs(['--storage', '/x', '--loopback', '--auto', 'accept', '--delay-ms', '5'], { OPENFILE_PEER_NAME: 'Zed', OPENFILE_PEER_NO_DISCOVERABLE: '1' });
    assert.deepEqual(a, { name: 'Zed', 'no-discoverable': true, storage: '/x', loopback: true, auto: 'accept', 'delay-ms': '5' });
    assert.deepEqual(policyFromArgs(a), { prompt: 'accept', confirm: 'yes', delayMs: 5 });
    assert.deepEqual(policyFromArgs({ auto: 'decline' }), { prompt: 'decline', confirm: 'yes', delayMs: 0 });
    assert.deepEqual(policyFromArgs({ auto: 'verify' }), { prompt: 'ignore', confirm: 'yes', delayMs: 0 });
    assert.throws(() => parseArgs(['--nope'], {}));
    assert.throws(() => parseArgs(['--name'], {}));
    assert.throws(() => policyFromArgs({ prompt: 'maybe' }));
  });

  it('the CLI talks JSON over stdio: ready, peers, a received file, a command reply, quit', async () => {
    const storage = makeTmp('ofcli');
    const mine = await (await import('./helpers')).makePeer('Dana', { policy: { confirm: 'yes' } });
    const child = spawn(process.execPath, [path.join(__dirname, '..', '..', 'peer', 'peer.js'), '--storage', storage, '--name', 'Cli', '--loopback', '--discovery-port', '0', '--auto', 'accept', '--computer-name', 'Cli-host'], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const lines: Array<Record<string, unknown>> = [];
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c: string) => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n')) !== -1) {
        lines.push(JSON.parse(buf.slice(0, i)));
        buf = buf.slice(i + 1);
      }
    });
    const exited = new Promise<number | null>((r) => child.on('exit', (c) => r(c)));
    stops.push(async () => void child.kill());
    const ev = (name: string): Promise<Record<string, unknown>> => until(() => lines.find((l) => l.event === name), `event ${name}`, 10_000);
    const ready = await ev('ready');
    assert.equal(ready.name, 'Cli');
    assert.equal(ready.online, true);
    const send = (o: object): void => void child.stdin.write(`${JSON.stringify(o)}\n`);

    // connect both ways, then Dana sends a file to the CLI peer (auto accept)
    send({ id: 'c1', cmd: 'connect', ip: `127.0.0.1:${mine.ports.udp}` });
    const r1 = await until(() => lines.find((l) => l.event === 'reply' && l.id === 'c1'), 'connect reply');
    assert.deepEqual((r1.result as { ok: boolean }).ok, true);
    const cliUdp = ready.discoveryPort as number;
    await mine.api.connectByIp(`127.0.0.1:${cliUdp}`);
    const cliPeer = await mine.waitFor((s) => s.peers.find((p) => p.name === 'Cli'), 'Cli visible');
    const dir = makeTmp('ofsrc');
    makeTree(dir, { 'cli.txt': 'from dana' });
    const res = await mine.api.send(cliPeer.id, { kind: 'paths', paths: [path.join(dir, 'cli.txt')] });
    assert.ok(res.ok);
    const done = await mine.waitResult(res.transferId);
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(readTree(ready.saveLocation as string)['cli.txt'], sha('from dana'));
    assert.ok(lines.some((l) => l.event === 'prompt'));
    assert.ok(lines.some((l) => l.event === 'peers'));
    // the CLI sends too (Dana auto-accept)
    mine.auto.setPolicy({ prompt: 'accept' });
    send({ id: 'c2', cmd: 'send', peer: 'Dana', paths: [path.join(dir, 'cli.txt')] });
    const r2 = await until(() => lines.find((l) => l.event === 'reply' && l.id === 'c2'), 'send reply');
    assert.equal((r2.result as { ok: boolean }).ok, true);
    await until(() => lines.find((l) => l.event === 'notice' && (l.notice as { kind: string; direction?: string; ok?: boolean }).direction === 'send' && (l.notice as { ok: boolean }).ok), 'send result notice', 10_000);
    // bad commands do not kill it
    child.stdin.write('not json\n');
    send({ id: 'c3', cmd: 'bogus' });
    await until(() => lines.find((l) => l.event === 'error'), 'error event');
    await until(() => lines.find((l) => l.event === 'reply' && l.id === 'c3' && l.error), 'bogus reply');
    send({ cmd: 'quit' });
    assert.equal(await exited, 0);
  });
});
