// e2e: idle CPU budgets (spec section 2.7 / 10), asserted. Extension-host CPU via process.cpuUsage() in the host (through
// the harness), webview renderer via CDP Performance.getMetrics TaskDuration (editors with CDP only). 10 s warm-up, then
// the median of 3 x 10 s windows, normalised to ms per 10 s. A baseline run with a stub extension (no OpenFile) shows the
// editor's own noise and is reported next to the numbers.
//
//   extension host, panel hidden            < 20 ms / 10 s       webview renderer, hidden   < 5 ms / 10 s
//   extension host, panel visible and idle  < 50 ms / 10 s       webview renderer, visible  < 20 ms / 10 s
//   (visible: also over 20 s windows, which include a discovery refresh)
//
// Slow: needs OPENFILE_E2E_SLOW=1. Run:  OPENFILE_E2E_SLOW=1 npm run test:e2e -- cpu
// Results (every sample) go to <OPENFILE_E2E_OUT>/cpu-results.json.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Editor, cdpConnect, openfileSession, sleep, until, type CdpClient, type Win } from './launch';
import { ARTIFACTS, EXE, HAS_CDP, NO_CDP_REASON, addPeer, skipWith, slowSuite, startRig, type Rig } from './fixture';

const BUDGET = { hostHidden: 20, hostVisible: 50, rendererHidden: 5, rendererVisible: 20 } as const;

const RESULTS = path.join(ARTIFACTS, 'cpu-results.json');
const results: Record<string, unknown> = {};
const save = (): void => {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  fs.writeFileSync(RESULTS, JSON.stringify({ editor: EXE, platform: process.platform, budgets: BUDGET, ...results }, null, 2));
};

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

/** Asserts the median of `samples` is under `budget`, reporting the baseline next to it. */
function underBudget(what: string, samples: number[], budget: number, baseline: number): void {
  const m = median(samples);
  assert.ok(m < budget, `${what}: median ${m} ms per 10 s is not under the budget of ${budget} ms (samples ${JSON.stringify(samples)}; editor baseline without OpenFile: ${baseline} ms)`);
}

slowSuite('e2e: idle CPU budgets', function () {
  this.timeout(900_000);
  let baseline = NaN;

  after(() => {
    if (Object.keys(results).length === 0) return;
    save();
    console.log(`[cpu] results: ${RESULTS}`);
  });

  it('baseline: the editor with a stub extension (no OpenFile) - reported, not a budget', async () => {
    const ed = new Editor({ exe: EXE, extension: null, testMode: false });
    try {
      const w = await ed.start();
      await sleep(10_000);
      const v = await measureHost(w);
      baseline = median(v);
      results.baselineHost = { samples: v, median: baseline };
      save();
      console.log(`[cpu] baseline (stub extension, no OpenFile) extension host: ${JSON.stringify(v)} ms per 10 s, median ${baseline}`);
    } finally {
      await ed.stop();
    }
  });

  for (const peers of [0, 3]) {
    describe(`panel HIDDEN, ${peers} peers`, function () {
      let rig: Rig;
      let c: CdpClient | undefined;
      before(async () => {
        rig = await startRig();
        if (HAS_CDP) c = await cdpConnect(rig.ed.cdpPort);
        for (let i = 0; i < peers; i++) await addPeer(rig, `Peer${i}`);
        await rig.w.cmd('workbench.action.closeSidebar');
        await until(async () => !(await rig.w.info()).panelVisible, 'panel hidden');
        await sleep(10_000); // warm-up
      });
      after(async () => {
        c?.close();
        await rig?.stop();
      });

      it(`extension host adds < ${BUDGET.hostHidden} ms per 10 s`, async () => {
        const v = await measureHost(rig.w);
        results[`hidden-${peers}peers-host`] = { samples: v, median: median(v) };
        save();
        console.log(`[cpu] hidden, ${peers} peers: extension host ms/10s`, v, 'median', median(v));
        underBudget(`hidden, ${peers} peers: extension host`, v, BUDGET.hostHidden, baseline);
      });

      it(`webview renderer TaskDuration < ${BUDGET.rendererHidden} ms per 10 s`, async function () {
        if (!HAS_CDP) skipWith(this, `idle CPU: hidden, ${peers} peers, renderer`, NO_CDP_REASON);
        const s = await openfileSession(c!);
        const r = await renderer(c!, s);
        results[`hidden-${peers}peers-renderer`] = { samples: r, median: median(r) };
        save();
        console.log(`[cpu] hidden, ${peers} peers: renderer TaskDuration ms/10s`, r, 'median', median(r));
        underBudget(`hidden, ${peers} peers: webview renderer`, r, BUDGET.rendererHidden, baseline);
      });
    });

    describe(`panel VISIBLE and idle, ${peers} peers`, function () {
      let rig: Rig;
      let c: CdpClient | undefined;
      before(async () => {
        rig = await startRig();
        if (HAS_CDP) c = await cdpConnect(rig.ed.cdpPort);
        for (let i = 0; i < peers; i++) await addPeer(rig, `Peer${i}`);
        await rig.w.cmd('openfile.open');
        await rig.w.cmd('openfile.test.setVisible', true, true); // the OS does not focus the test app: report focus to the leader
        await sleep(10_000); // warm-up
      });
      after(async () => {
        c?.close();
        await rig?.stop();
      });

      it(`extension host < ${BUDGET.hostVisible} ms per 10 s (3 x 10 s windows)`, async () => {
        const v = await measureHost(rig.w, 10_000, 3, true);
        results[`visible-${peers}peers-host`] = { samples: v, median: median(v) };
        save();
        console.log(`[cpu] visible, ${peers} peers: extension host ms/10s`, v, 'median', median(v));
        underBudget(`visible, ${peers} peers: extension host (10 s windows)`, v, BUDGET.hostVisible, baseline);
      });

      it(`extension host < ${BUDGET.hostVisible} ms per 10 s over 3 x 20 s windows that include a discovery refresh`, async () => {
        const v20 = await measureHost(rig.w, 20_000, 3, true);
        const eng = await rig.w.engine();
        assert.equal(eng.discovery.refreshActive, true, 'the refresh rule was active while measuring');
        results[`visible-${peers}peers-host-20s`] = { samplesNormalised: v20, median: median(v20), refreshActive: eng.discovery.refreshActive };
        save();
        console.log(`[cpu] visible, ${peers} peers: extension host ms/10s over 20 s windows`, v20, 'median', median(v20), 'refreshActive', eng.discovery.refreshActive);
        underBudget(`visible, ${peers} peers: extension host (20 s windows)`, v20, BUDGET.hostVisible, baseline);
      });

      it(`webview renderer TaskDuration < ${BUDGET.rendererVisible} ms per 10 s`, async function () {
        if (!HAS_CDP) skipWith(this, `idle CPU: visible, ${peers} peers, renderer`, NO_CDP_REASON);
        await rig.w.cmd('openfile.test.setVisible', true, true);
        const s = await openfileSession(c!);
        const r = await renderer(c!, s);
        results[`visible-${peers}peers-renderer`] = { samples: r, median: median(r) };
        save();
        console.log(`[cpu] visible, ${peers} peers: renderer TaskDuration ms/10s`, r, 'median', median(r));
        underBudget(`visible, ${peers} peers: webview renderer`, r, BUDGET.rendererVisible, baseline);
      });
    });
  }

  describe('three windows of one profile, panel hidden in all', function () {
    let rig: Rig;
    before(async () => {
      rig = await startRig();
    });
    after(async () => rig?.stop());

    it(`extension host < ${BUDGET.hostHidden} ms per 10 s in every window`, async () => {
      const w2 = await rig.ed.openWindow();
      const w3 = await rig.ed.openWindow();
      for (const w of [rig.w, w2, w3]) await w.cmd('workbench.action.closeSidebar').catch(() => undefined);
      await sleep(10_000);
      const out: number[][] = [];
      for (const w of [rig.w, w2, w3]) out.push(await measureHost(w));
      results['three-windows-hidden-host'] = out.map((s) => ({ samples: s, median: median(s) }));
      save();
      console.log('[cpu] 3 windows hidden: extension host ms/10s per window', out, 'medians', out.map(median));
      out.forEach((s, i) => underBudget(`3 windows hidden, window ${i + 1}: extension host`, s, BUDGET.hostHidden, baseline));
    });
  });
});
