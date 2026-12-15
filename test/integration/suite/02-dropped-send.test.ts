// A dropped selection travels the real pull path: webview File objects -> postMessage(ArrayBuffer) -> extension host ->
// engine -> TCP -> a headless peer. Synthetic in-memory files are staged with the test hook (a real OS drop cannot be
// automated in every editor), then the Send and confirm buttons are clicked in the webview like a user would.
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HeadlessPeer } from '../../peer/peer';
import { cmd, describePanel, until } from './helpers';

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

const pattern = (i: number): number => (i ^ (i >>> 8) ^ (i >>> 16)) & 0xff;

describe('OpenFile dropped files over the pull path (headless peer)', function () {
  this.timeout(120_000);
  let peer: HeadlessPeer | undefined;
  let tmp = '';

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openfile-it-peer-'));
    peer = await HeadlessPeer.create({
      storageDir: path.join(tmp, 'peer'),
      name: 'Peer',
      editor: 'Cursor',
      computerName: 'Peer-Mac',
      discoveryPort: await freeUdpPort(),
      loopback: true,
      saveLocation: path.join(tmp, 'received'),
      policy: { prompt: 'accept', confirm: 'yes' },
    });
  });

  after(async () => {
    await peer?.stop();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('stages dropped files, sends them to a peer, and every byte arrives', async () => {
    const p = peer!;
    await until(async () => (await cmd<{ phase: string }>('openfile.test.info')).phase === 'running', 'the engine to run');
    const named = await cmd<{ ok: boolean }>('openfile.test.setName', 'Tester');
    assert.equal(named.ok, true);
    await until(async () => {
      const s = await describePanel();
      return s.state === 'main' || s.state === 'off' ? s : undefined;
    }, 'the main layout');
    await cmd('openfile.test.setDiscoverable', true);

    // Introduce the headless peer (loopback), like "Connect by IP".
    const c = await cmd<{ ok: boolean; error?: string }>('openfile.test.connectByIp', `127.0.0.1:${p.ports.udp}`);
    assert.equal(c.ok, true, JSON.stringify(c));
    const peerId = await until(async () => {
      const snap = await cmd<{ peers: Array<{ id: string; name: string }> }>('openfile.test.engineSnapshot');
      return snap.peers.find((x) => x.name === 'Peer')?.id;
    }, 'the peer to appear in the nearby list', 30_000);

    const row = await until(async () => {
      const d = await describePanel();
      return d.peers.find((x) => x.id === peerId);
    }, 'the peer row in the panel');
    assert.equal(row.name, 'Peer');
    assert.match(row.sub, /Peer-Mac · Cursor/);
    assert.ok(row.badges.includes('New') && row.badges.includes('added by IP'), JSON.stringify(row.badges));

    // Stage synthetic dropped files: a folder tree with an empty file and an empty folder, plus a lone file.
    const files = [
      { path: 'proj/a.txt', text: 'hello from the webview' },
      { path: 'proj/ünï çödé.txt', text: 'unicode name' },
      { path: 'proj/big.bin', size: 3_000_000 },
      { path: 'proj/empty.txt', text: '' },
      { path: 'proj/emptydir', dir: true },
      { path: 'solo.md', text: '# solo' },
    ];
    await cmd('openfile.test.stageDropped', files);
    const staged = (await until(async () => (await describePanel()).staged, 'the staged list'))!;
    assert.equal(staged.kind, 'dropped');
    assert.deepEqual(staged.items.map((i) => i.name).sort(), ['proj', 'solo.md']);
    assert.match(staged.total, /2 items · 3\.0 MB/);
    assert.equal(staged.error, null);

    const click = await cmd<{ clicked: boolean }>('openfile.test.click', { act: 'send', peer: peerId });
    assert.equal(click.clicked, true);

    // First contact: the sender confirms the code (in the panel, as the spec says).
    await until(async () => {
      const d = await describePanel();
      return d.peers.find((x) => x.id === peerId)?.transfer === 'confirm' ? d : undefined;
    }, 'the confirm-code block', 30_000);
    const confirm = await describePanel();
    assert.match(confirm.peers.find((x) => x.id === peerId)!.transferText, /Does Peer’s screen show \d{3} \d{3}\?/);
    assert.equal((await cmd<{ clicked: boolean }>('openfile.test.click', { act: 'confirm-yes' })).clicked, true);

    const done = await p.waitNotice((n) => n.kind === 'transfer-result' && n.direction === 'receive', 'the receive result', 60_000);
    assert.equal((done as { ok: boolean; status: string }).ok, true, JSON.stringify(done));

    const recv = path.join(tmp, 'received');
    assert.equal(fs.readFileSync(path.join(recv, 'proj', 'a.txt'), 'utf8'), 'hello from the webview');
    assert.equal(fs.readFileSync(path.join(recv, 'proj', 'ünï çödé.txt'), 'utf8'), 'unicode name');
    assert.equal(fs.readFileSync(path.join(recv, 'proj', 'empty.txt'), 'utf8'), '');
    assert.ok(fs.statSync(path.join(recv, 'proj', 'emptydir')).isDirectory());
    assert.equal(fs.readFileSync(path.join(recv, 'solo.md'), 'utf8'), '# solo');
    const big = fs.readFileSync(path.join(recv, 'proj', 'big.bin'));
    assert.equal(big.length, 3_000_000);
    for (let i = 0; i < big.length; i++) {
      if (big[i] !== pattern(i)) assert.fail(`byte ${i} differs`);
    }

    // The sender's panel: the staged list is gone and the person row says "Sent".
    const after = await until(async () => {
      const d = await describePanel();
      return d.staged === null && d.peers.find((x) => x.id === peerId)?.transfer === 'outcome' ? d : undefined;
    }, 'the Sent outcome');
    assert.match(after.peers.find((x) => x.id === peerId)!.transferText, /Sent/);
    assert.equal(after.cspViolations, 0);
    const eng = await cmd<{ transfers: unknown[]; history: Array<{ direction: string; status: string; items: number }> }>('openfile.test.engineSnapshot');
    assert.equal(eng.transfers.length, 0);
    assert.equal(eng.history[0]?.status, 'completed');
  });
});
