// Phase 4 validation: the headless peer CLI (test/peer/peer.ts) that Phase 5 and the integration tests drive.
// (a) its identity must be stable per --storage dir; (b) `send` must work after its peer table expired.
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'mocha';
import { HeadlessPeer } from '../../peer/peer';

const ROOT = path.resolve(__dirname, '../../../..');
const PEER_JS = path.join(ROOT, 'out', 'test', 'peer', 'peer.js');

class Cli {
  readonly proc: ChildProcessWithoutNullStreams;
  readonly events: Array<Record<string, any>> = [];
  private buf = '';
  private next = 1;
  private waiters: Array<() => void> = [];

  constructor(args: string[]) {
    this.proc = spawn(process.execPath, [PEER_JS, ...args], { stdio: ['pipe', 'pipe', 'pipe'] }); // stdin stays open: the peer exits when it closes
    this.proc.stdout.on('data', (d: Buffer) => {
      this.buf += d.toString('utf8');
      let i: number;
      while ((i = this.buf.indexOf('\n')) !== -1) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        try {
          this.events.push(JSON.parse(line) as Record<string, any>);
        } catch {
          /* not json */
        }
        for (const w of this.waiters.splice(0)) w();
      }
    });
  }

  async waitEvent(pred: (e: Record<string, any>) => boolean, ms = 20_000): Promise<Record<string, any>> {
    const t0 = Date.now();
    for (;;) {
      const e = this.events.find(pred);
      if (e) return e;
      if (Date.now() - t0 > ms) throw new Error(`timed out; events: ${JSON.stringify(this.events).slice(0, 800)}`);
      await new Promise<void>((r) => {
        this.waiters.push(r);
        setTimeout(r, 200);
      });
    }
  }

  async cmd(c: Record<string, unknown>, ms = 20_000): Promise<any> {
    const id = this.next++;
    this.proc.stdin.write(`${JSON.stringify({ ...c, id })}\n`);
    const r = await this.waitEvent((e) => e.event === 'reply' && e.id === id, ms);
    if (r.error) throw new Error(String(r.error));
    return r.result;
  }

  async quit(): Promise<void> {
    if (this.proc.exitCode !== null) return;
    this.proc.stdin.write('{"cmd":"quit"}\n');
    await new Promise<void>((r) => {
      this.proc.once('exit', () => r());
      setTimeout(() => {
        this.proc.kill('SIGKILL');
        r();
      }, 5000);
    });
  }
}

function freeUdpPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket('udp4');
    s.once('error', reject);
    s.bind(0, '0.0.0.0', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

describe('p4 validation: headless peer CLI (test/peer/peer.ts)', function () {
  this.timeout(240_000);
  const tmps: string[] = [];
  const clis: Cli[] = [];
  after(async () => {
    for (const c of clis) await c.quit();
    for (const t of tmps) await fs.promises.rm(t, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); // async: see p2b/helpers cleanupTmp
  });
  const mkTmp = (): string => {
    const t = fs.mkdtempSync(path.join(os.tmpdir(), 'p4-peercli-'));
    tmps.push(t);
    return t;
  };

  it('[BUG][low] (a) the identity is stable across runs that share one --storage dir (documented: "state.json, key file")', async () => {
    const dir = mkTmp();
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const cli = new Cli(['--storage', dir, '--name', 'Stable', '--loopback', '--discovery-port', '0']);
      clis.push(cli);
      const ready = await cli.waitEvent((e) => e.event === 'ready');
      ids.push(ready.id as string);
      await cli.quit();
    }
    assert.equal(ids[0], ids[1], `device id changed between two runs with the same --storage (${ids.join(' vs ')}): the key slot is named after a random --hub-id`);
  });

  it('[BUG][low] (b) `send` refreshes / waits for peers instead of failing with "no peer matching" when the peer table has expired', async () => {
    const dir = mkTmp();
    const bDir = mkTmp();
    const b = await HeadlessPeer.create({ storageDir: bDir, name: 'Bee', loopback: true, discoveryPort: await freeUdpPort(), hubId: 'beehub1', policy: { prompt: 'accept', confirm: 'yes' } });
    try {
      const cli = new Cli(['--storage', dir, '--name', 'Aye', '--loopback', '--discovery-port', '0', '--auto', 'verify']);
      clis.push(cli);
      await cli.waitEvent((e) => e.event === 'ready');
      const connected = await cli.cmd({ cmd: 'connect', ip: `127.0.0.1:${b.ports.udp}` });
      assert.equal(connected.ok, true);
      await cli.waitEvent((e) => e.event === 'peers' && e.peers.some((p: { name: string }) => p.name === 'Bee'));
      // The CLI never refreshes by itself (no panel): after the expiry window the entry is gone.
      await new Promise((r) => setTimeout(r, 62_000));
      const peers = (await cli.cmd({ cmd: 'peers' })).peers as Array<{ name: string }>;
      const file = path.join(dir, 'f.txt');
      fs.writeFileSync(file, 'hello');
      const sent = await cli.cmd({ cmd: 'send', peer: 'Bee', paths: [file] });
      assert.notEqual(sent.error ?? '', `no peer matching Bee`, `peer table after 62 s: ${JSON.stringify(peers.map((p) => p.name))}`);
      assert.equal(sent.ok, true, JSON.stringify(sent));
    } finally {
      await b.stop();
    }
  });
});
