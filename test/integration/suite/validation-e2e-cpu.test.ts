// Phase 4 validation e2e: idle CPU budget (spec section 2.7 / 10). Extension-host CPU via process.cpuUsage() in
// the host (through the harness), webview renderer via CDP Performance.getMetrics TaskDuration. 10 s warm-up, then
// the median of 3 x 10 s windows. A baseline run with a stub extension shows the editor's own noise.
// Run:  npx mocha --no-config --timeout 900000 out/test/integration/suite/validation-e2e-cpu.test.js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Editor, EDITORS, cdpConnect, openfileSession, sleep, until, type CdpClient, type Win } from './validation-launch';
import { addPeer, startRig, suite } from './validation-fixture';

const RESULTS = process.env.OPENFILE_VAL_CPU_OUT || '/private/tmp/claude-501/s/335799484010/scratchpad/p4val/cpu-results.json';
const results: Record<string, unknown> = fs.existsSync(RESULTS) ? JSON.parse(fs.readFileSync(RESULTS, 'utf8')) : {};
const save = (): void => fs.writeFileSync(RESULTS, JSON.stringify(results, null, 2));

const median = (a: number[]): number => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]!;
const cpuMs = async (w: Win): Promise<number> => {
  const u = await w.eval<{ user: number; system: number }>(`return process.cpuUsage();`);
  return (u.user + u.system) / 1000;
};

async function measureHost(w: Win, windowMs = 10_000, n = 3, keepFocus = false): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    // The OS does not give the test app focus; a real blur event would switch the refresh rule off. Re-assert it per window.
    if (keepFocus) await w.cmd('openfile.test.setVisible', true, true);
    const a = await cpuMs(w);
    await sleep(windowMs);
    const b = await cpuMs(w);
    out.push(Math.round(((b - a) * 10_000) / windowMs) / 10); // normalised to ms per 10 s
  }
  return out;
}

async function renderer(c: CdpClient, session: string, windowMs = 10_000, n = 3): Promise<number[]> {
  await c.send('Performance.enable', {}, session);
  const get = async (): Promise<number> => {
    const r = await c.send('Performance.getMetrics', {}, session);
    const m = (r.metrics as Array<{ name: string; value: number }>).find((x) => x.name === 'TaskDuration');
    return m ? m.value * 1000 : NaN;
  };
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = await get();
    await sleep(windowMs);
    const b = await get();
    out.push(Math.round(((b - a) * 10_000) / windowMs) / 10);
  }
  return out;
}

suite('p4 validation e2e: idle CPU (VS Code)', function () {
  this.timeout(900_000);

  it('baseline: the editor with a stub extension (no OpenFile)', async () => {
    const ed = new Editor({ exe: EDITORS.vscode, extension: null, testMode: false });
    try {
      const w = await ed.start();
      await sleep(10_000);
      const v = await measureHost(w);
      results.baselineHost = { samples: v, median: median(v) };
      save();
      console.log('baseline ext host ms/10s', v);
    } finally {
      await ed.stop();
    }
  });

  for (const peers of [0, 3]) {
    it(`OpenFile idle, panel HIDDEN, ${peers} peers: host CPU`, async () => {
      const rig = await startRig();
      try {
        for (let i = 0; i < peers; i++) await addPeer(rig, `Peer${i}`);
        await rig.w.cmd('workbench.action.closeSidebar');
        await until(async () => !(await rig.w.info()).panelVisible, 'panel hidden');
        await sleep(10_000); // warm-up
        const v = await measureHost(rig.w);
        results[`hidden-${peers}peers-host`] = { samples: v, median: median(v) };
        save();
        console.log(`hidden, ${peers} peers: host ms/10s`, v);
      } finally {
        await rig.stop();
      }
    });

    it(`OpenFile idle, panel VISIBLE, ${peers} peers: host CPU (3 x 10 s) and (3 x 20 s windows that include a discovery refresh), renderer TaskDuration`, async () => {
      const rig = await startRig();
      const c = await cdpConnect(rig.ed.cdpPort);
      try {
        for (let i = 0; i < peers; i++) await addPeer(rig, `Peer${i}`);
        await rig.w.cmd('openfile.open');
        await rig.w.cmd('openfile.test.setVisible', true, true); // the OS does not focus the test app: report focus to the leader
        const s = await openfileSession(c);
        await sleep(10_000);
        const v = await measureHost(rig.w, 10_000, 3, true);
        const v20 = await measureHost(rig.w, 20_000, 3, true);
        const r = await renderer(c, s);
        const eng = await rig.w.engine();
        assert.equal(eng.discovery.refreshActive, true, 'the refresh rule was active while measuring');
        results[`visible-${peers}peers-host`] = { samples: v, median: median(v), samples20sNormalised: v20, median20: median(v20), refreshActive: eng.discovery.refreshActive };
        results[`visible-${peers}peers-renderer`] = { samples: r, median: median(r) };
        save();
        console.log(`visible, ${peers} peers: host ms/10s`, v, '20s windows', v20, 'renderer TaskDuration ms/10s', r, 'refreshActive', eng.discovery.refreshActive);
      } finally {
        c.close();
        await rig.stop();
      }
    });
  }

  it('OpenFile idle, panel HIDDEN: renderer TaskDuration of the retained webview', async () => {
    const rig = await startRig();
    const c = await cdpConnect(rig.ed.cdpPort);
    try {
      const s = await openfileSession(c);
      await rig.w.cmd('workbench.action.closeSidebar');
      await until(async () => !(await rig.w.info()).panelVisible, 'panel hidden');
      await sleep(10_000);
      const r = await renderer(c, s);
      results['hidden-0peers-renderer'] = { samples: r, median: median(r) };
      save();
      console.log('hidden renderer TaskDuration ms/10s', r);
    } finally {
      c.close();
      await rig.stop();
    }
  });

  it('three windows of one profile, panel hidden in all: host CPU per window', async () => {
    const rig = await startRig();
    try {
      const w2 = await rig.ed.openWindow();
      const w3 = await rig.ed.openWindow();
      for (const w of [rig.w, w2, w3]) await w.cmd('workbench.action.closeSidebar').catch(() => undefined);
      await sleep(10_000);
      const out: number[][] = [];
      for (const w of [rig.w, w2, w3]) out.push(await measureHost(w));
      results['three-windows-hidden-host'] = out.map((s) => ({ samples: s, median: median(s) }));
      save();
      console.log('3 windows hidden host ms/10s', out);
    } finally {
      await rig.stop();
    }
  });
});
