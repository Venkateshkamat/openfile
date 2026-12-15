// Phase 4 validation: nothing the webview supplies can become a filesystem path. A "pulled" send (what a dropped
// selection becomes) with hostile raw segments goes through a real sender and a real receiver (headless peers on
// loopback); everything that arrives must land INSIDE the receiver's save folder with sanitized names.
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'mocha';
import { HeadlessPeer } from '../../peer/peer';
import type { PullFn } from '../../../src/core/transfer';
import { planPull } from '../../../src/webview/pullplan';
import { parseWebviewMessage } from '../../../src/host/protocol';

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

describe('p4 validation: hostile dropped-selection names cannot escape the save folder', function () {
  this.timeout(60_000);
  let tmp = '';
  let a: HeadlessPeer;
  let b: HeadlessPeer;

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p4-hostile-'));
    fs.mkdirSync(path.join(tmp, 'jail'));
    const mk = async (name: string, extra: object = {}): Promise<HeadlessPeer> =>
      HeadlessPeer.create({ storageDir: path.join(tmp, name), name, loopback: true, discoveryPort: await freeUdpPort(), hubId: `h${name}${Math.random().toString(16).slice(2, 8)}`, ...extra });
    a = await mk('Sender');
    b = await mk('Receiver', { saveLocation: path.join(tmp, 'jail', 'saved'), policy: { prompt: 'accept', confirm: 'yes' } });
    await a.connectTo(b);
    await b.connectTo(a);
  });
  after(async () => {
    await a?.stop();
    await b?.stop();
    await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const HOSTILE: Array<{ segments: string[]; kind: 'file' | 'dir'; size: number }> = [
    { segments: ['..', '..', 'evil1.txt'], kind: 'file', size: 4 },
    { segments: ['/etc', 'evil2'], kind: 'file', size: 4 },
    { segments: ['C:\\Windows', 'evil3'], kind: 'file', size: 4 },
    { segments: ['a\\..\\..\\evil4'], kind: 'file', size: 4 },
    { segments: ['x', '.', '..', 'evil5'], kind: 'file', size: 4 },
    { segments: ['nul\u0000byte'], kind: 'file', size: 4 },
    { segments: ['\u202Egpj.exe'], kind: 'file', size: 4 },
    { segments: ['<img src=x onerror=alert(1)>.txt'], kind: 'file', size: 4 },
    { segments: ['dir', ''], kind: 'dir', size: 0 },
    { segments: ['.openfile-evil'], kind: 'file', size: 4 },
  ];

  it('the validator accepts these (they are only strings); the engine and receiver must neutralize them', async () => {
    const msg = parseWebviewMessage({ type: 'send', reqId: 1, peerId: 'a'.repeat(32), source: { kind: 'dropped', srcId: 1, items: HOSTILE } });
    assert.equal(msg.ok, true);

    const pull: PullFn = async (_seq, entryIndex, offset, maxBytes) => {
      const plan = planPull(HOSTILE, entryIndex, offset, maxBytes);
      if (!plan.ok) throw new Error(plan.error);
      const total = plan.segments.reduce((n, x) => n + x.length, 0);
      return { segments: plan.segments, payload: new Uint8Array(Buffer.alloc(total, 0x44)) };
    };
    const peer = a.findPeer('Receiver')!;
    const r = await a.api.send(peer.id, { kind: 'pulled', items: HOSTILE, pull });
    if (!r.ok) {
      // Refusing the whole selection up front is also a safe outcome.
      assert.ok(r.error.length > 0);
    } else {
      await a.waitResult(r.transferId, 30_000).catch(() => undefined);
    }
    // Nothing may exist outside <tmp>/jail/saved, whatever happened.
    const outside: string[] = [];
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (/evil/.test(e.name) && !p.startsWith(path.join(tmp, 'jail', 'saved'))) outside.push(p);
        if (e.isDirectory() && !p.startsWith(path.join(tmp, 'Sender')) && !p.startsWith(path.join(tmp, 'Receiver', 'state'))) walk(p);
      }
    };
    walk(tmp);
    assert.deepEqual(outside, []);
    for (const f of ['/etc/evil2', '/evil1.txt', path.join(os.tmpdir(), 'evil1.txt'), path.join(os.homedir(), 'evil1.txt')]) assert.equal(fs.existsSync(f), false, f);
    const jail = fs.readdirSync(path.join(tmp, 'jail'));
    assert.deepEqual(jail.filter((n) => n !== 'saved'), [], 'nothing next to the save folder');
    const saved = path.join(tmp, 'jail', 'saved');
    if (fs.existsSync(saved)) {
      const got = fs.readdirSync(saved);
      console.log('received names:', JSON.stringify(got));
      for (const n of got) assert.ok(!/[\\\u0000\u202e]/.test(n) && n !== '..' && n !== '.', `unsafe received name ${JSON.stringify(n)}`);
    }
  });
});
