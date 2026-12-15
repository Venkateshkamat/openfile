// e2e (node side, launches real editors via launch.ts). Run: npm run test:e2e -- boot
// Covers: the first-run notification (fresh profile, panel already open, two windows, restart), test-mode gating.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Editor, cdpConnect, evalInWebview, openfileSession, sleep, until, type Win } from './launch';
import { EXE, HAS_CDP, skipWith, suite } from './fixture';

interface Rec {
  id: number;
  severity: string;
  message: string;
  buttons: string[];
  answered?: string;
}
const FIRST_RUN = 'Set your name to start sharing';
/**
 * Runs in the extension host: the UDP sockets of that process, with the first tool that exists (lsof on macOS/Linux, ss on Linux,
 * netstat on Windows). `tool` is null when none can be run, so the check never passes vacuously.
 */
const UDP_SOCKETS_JS = `
const cp = require('node:child_process');
const pid = process.pid;
const run = (cmd, args, okStatuses) => {
  try { return cp.execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch (e) { return e && typeof e.status === 'number' && okStatuses.includes(e.status) ? String(e.stdout || '') : null; }
};
if (process.platform === 'win32') {
  const out = run('netstat', ['-ano', '-p', 'UDP'], []);
  if (out !== null) return { tool: 'netstat', out: out.split(/\\r?\\n/).filter((l) => l.trim().split(/\\s+/).pop() === String(pid)).join('\\n') };
  return { tool: null, out: '' };
}
const lsof = run('lsof', ['-nP', '-a', '-p', String(pid), '-i', 'UDP'], [1]); // lsof exits 1 when nothing matches
if (lsof !== null) return { tool: 'lsof', out: lsof };
const ss = run('ss', ['-H', '-uanp'], []);
if (ss !== null) return { tool: 'ss', out: ss.split('\\n').filter((l) => l.includes('pid=' + pid + ',')).join('\\n') };
return { tool: null, out: '' };`;

const notes = (w: Win): Promise<Rec[]> => w.cmd<Rec[]>('openfile.test.notifications');

suite('e2e: first run (spec section 1)', function () {
  this.timeout(300_000);
  let ed: Editor;
  after(async () => {
    await ed?.stop();
    if (ed) fs.rmSync(ed.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); // keepRoot: the profile was reused across a restart
  });

  it('[first-run] fresh profile, panel already open, two windows: exactly one notification, with a Set Name button that opens the name card; never again after a restart', async () => {
    ed = new Editor({ exe: EXE, cdp: HAS_CDP, env: { OPENFILE_E2E_OPEN_PANEL: '1' }, keepRoot: true });
    const w1 = await ed.start();
    await until(async () => (await w1.info()).phase === 'running', 'engine running', 60_000);
    // Give the first-run logic time to fire (it waits for a focused target window).
    const got1 = await until(async () => (await notes(w1)).filter((n) => n.message === FIRST_RUN), 'the first-run notification', 30_000).catch(() => [] as Rec[]);
    assert.equal(got1.length, 1, `window 1 notifications: ${JSON.stringify(await notes(w1))}`);
    assert.deepEqual(got1[0]!.buttons, ['Set Name']);
    assert.equal(got1[0]!.severity, 'info');

    // (Checked before the second window exists: with two windows the CDP target would be ambiguous.)
    // The button opens the name card with the input focused.
    assert.equal(await w1.cmd('openfile.test.pressNotification', got1[0]!.id, 'Set Name'), true);
    const d = await until(async () => {
      const x = await w1.describe(false);
      return x.state === 'name-card' ? x : undefined;
    }, 'the name card');
    assert.equal(d.nameCard.inputValue, '');
    if (ed.cdpPort) {
      const c = await cdpConnect(ed.cdpPort);
      try {
        const s = await openfileSession(c);
        const active = await until(async () => {
          const id = await evalInWebview<string>(c, s, `return D.activeElement && D.activeElement.id || ''`);
          return id === 'namefield' ? id : undefined;
        }, 'the name field to be focused', 15_000).catch(() => '');
        assert.equal(active, 'namefield', 'Set Name must focus the name field');
      } finally {
        c.close();
      }
    }

    const w2 = await ed.openWindow();
    await until(async () => (await w2.info()).phase === 'running', 'window 2 engine', 60_000);
    await sleep(6000);
    const n1 = (await notes(w1)).filter((n) => n.message === FIRST_RUN);
    const n2 = (await notes(w2)).filter((n) => n.message === FIRST_RUN);
    assert.equal(n1.length + n2.length, 1, `shown ${n1.length} + ${n2.length} times across two windows`);

    // Restart with the same profile, still unnamed: the notification must not come back.
    const r1 = await ed.restart();
    await until(async () => (await r1.info()).phase === 'running', 'engine running after restart', 60_000);
    await sleep(8000);
    const again = (await notes(r1)).filter((n) => n.message === FIRST_RUN);
    assert.equal(again.length, 0, 'the first-run notification is shown once ever, not once per start');
  });
});

suite('e2e: test hooks are absent without OPENFILE_TEST=1 (spec section 8)', function () {
  this.timeout(180_000);
  for (const value of [undefined, '0', 'true', ' 1', 'yes']) {
    it(`OPENFILE_TEST=${JSON.stringify(value)} registers no openfile.test.* command and ignores OPENFILE_DISCOVERY_PORT`, async function () {
      const ed = new Editor({ exe: EXE, testMode: false, env: { ...(value !== undefined ? { OPENFILE_TEST: value } : {}), OPENFILE_DISCOVERY_PORT: '45999' } });
      try {
        const w = await ed.start();
        const all = await w.eval<string[]>(`return await vscode.commands.getCommands(true);`);
        assert.deepEqual(all.filter((c) => c.startsWith('openfile.test.')), []);
        for (const c of ['openfile.open', 'openfile.sendFiles', 'openfile.changeName', 'openfile.toggleDiscoverable', 'openfile.connectByIp', 'openfile.sendFromExplorer']) assert.ok(all.includes(c), c);
        // An unnamed profile opens no sockets at all: neither the override port nor the real one.
        await sleep(3000);
        const sockets = await w.eval<{ tool: string | null; out: string }>(UDP_SOCKETS_JS);
        if (!sockets.tool) skipWith(this, 'test hooks absent without OPENFILE_TEST=1 (UDP socket check)', 'none of lsof, ss or netstat is available to list the extension host\'s UDP sockets');
        assert.ok(!/45999|41917/.test(sockets.out), `unnamed profile has UDP sockets (${sockets.tool}): ${sockets.out}`);
      } finally {
        await ed.stop();
      }
    });
  }
});
