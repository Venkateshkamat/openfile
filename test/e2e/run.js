// e2e runner (spec section 10): drives a REAL editor (VS Code or Cursor) from plain Node, with a tiny harness extension next
// to OpenFile (see launch.ts / harness.ts), for the suites in out/test/e2e/*.test.js. Usage:
//
//   npm run test:e2e                                  # VS Code (installed, else the latest stable is downloaded)
//   npm run test:e2e -- ui drop                       # only these suites (file names without .test.js)
//   OPENFILE_EDITOR=/path/to/editor-binary npm run test:e2e        # another editor, for example Cursor
//   OPENFILE_VSCODE_VERSION=1.90.0 npm run test:e2e   # a downloaded VS Code version ("stable" = the latest)
//   OPENFILE_E2E_SLOW=1 npm run test:e2e              # also the slow suites: idle CPU budgets (cpu) and request expiry (expiry)
//
// OPENFILE_EDITOR is the one variable that names the editor (OPENFILE_VAL_EXE is an alias). Other knobs:
//   OPENFILE_E2E_CDP=0|1   force CDP off / on (default: on, except for Cursor, whose production build refuses it)
//   OPENFILE_E2E_OUT=dir   screenshots and cpu-results.json (default out/e2e)
//   OPENFILE_E2E_GREP=re   only tests whose title matches
//
// Exit code: 0 only when at least one test ran and none failed. Suites that cannot run here (no CDP, slow, wrong platform) are
// skipped with a reason that is printed in the summary.
//
// Every editor gets its own free OPENFILE_DISCOVERY_PORT (never 41917) and openfile.saveLocation in a temp dir. All temp dirs
// live under one directory this run owns; it is removed at the end, and any process still running from it is killed.
const fs = require('node:fs');
const os = require('node:os');
const dgram = require('node:dgram');
const path = require('node:path');
const Mocha = require('mocha');
const { locateEditor } = require('../support/editor');

const root = path.resolve(__dirname, '..', '..');
const compiled = path.join(root, 'out', 'test', 'e2e');
const tag = 'e2e';

/** Informational: can this machine loop a multicast datagram back to itself? (The e2e peers never need it: they use Connect by IP on 127.0.0.1.) */
function probeMulticast() {
  return new Promise((resolve) => {
    const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const done = (v) => {
      clearTimeout(timer);
      try {
        s.close();
      } catch {
        /* closed */
      }
      resolve(v);
    };
    const timer = setTimeout(() => done('unavailable (a multicast datagram did not come back within 1 s)'), 1000);
    s.once('error', (e) => done(`unavailable (${e.code || e.message})`));
    s.once('message', () => done('available'));
    s.bind(0, '0.0.0.0', () => {
      try {
        s.addMembership('239.255.70.70');
        s.setMulticastLoopback(true);
        s.send('probe', s.address().port, '239.255.70.70', (e) => e && done(`unavailable (${e.code || e.message})`));
      } catch (e) {
        done(`unavailable (${e.code || e.message})`);
      }
    });
  });
}

async function main() {
  const names = process.argv.slice(2).filter((a) => !a.startsWith('-'));
  if (!fs.existsSync(compiled)) {
    console.error(`[${tag}] ${compiled} is missing: compile first (npm run test:e2e does: compile and build:tests).`);
    return 2;
  }
  let files = fs
    .readdirSync(compiled)
    .filter((f) => f.endsWith('.test.js'))
    .sort();
  if (names.length) {
    files = files.filter((f) => names.includes(f.replace(/\.test\.js$/, '')));
    const unknown = names.filter((n) => !files.includes(`${n}.test.js`));
    if (unknown.length) {
      console.error(`[${tag}] unknown suite(s): ${unknown.join(', ')}`);
      return 2;
    }
  }
  if (files.length === 0) {
    console.error(`[${tag}] no suite files found in ${compiled}`);
    return 1;
  }

  let located;
  try {
    located = await locateEditor(tag);
  } catch (e) {
    console.error(e && e.message ? e.message : e);
    return e && e.exitCode ? e.exitCode : 1;
  }
  process.env.OPENFILE_EDITOR = located.exe;
  delete process.env.OPENFILE_VAL_EXE;

  // Short paths (see mkTmp in launch.ts): <base>/ofe-xxxxxx/ofv-xxxxxx/user-data/1.xxx-main.sock must stay under ~100 bytes. The OS temp
  // dir does on macOS (/var/folders/..., 49 bytes) and Linux; if it is longer, use /tmp when there is one.
  const base = process.platform !== 'win32' && os.tmpdir().length + 48 > 100 && fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
  const tmp = fs.mkdtempSync(path.join(base, 'ofe-'));
  process.env.OPENFILE_E2E_TMP = tmp;
  const out = path.resolve(process.env.OPENFILE_E2E_OUT || path.join(root, 'out', 'e2e'));
  process.env.OPENFILE_E2E_OUT = out;
  fs.mkdirSync(out, { recursive: true });

  // The compiled helpers (they read the environment set above when first loaded).
  const launch = require(path.join(compiled, 'launch.js'));
  const fixture = require(path.join(compiled, 'fixture.js'));

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      launch.killAllEditors();
      launch.killMatching(tmp);
    } catch {
      /* best effort */
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      console.error(`\n[${tag}] ${sig}: stopping the editors this run started`);
      cleanup();
      process.exit(130);
    });
  }
  // However this process ends (a crash, a closed stdout pipe), no editor of this run outlives it.
  process.on('exit', cleanup);
  process.on('uncaughtException', (e) => {
    try {
      console.error(`[${tag}] failed:`, e && e.stack ? e.stack : e);
    } catch {
      /* stderr closed */
    }
    cleanup();
    process.exit(1);
  });

  const multicast = await probeMulticast();
  console.log(`[${tag}] editor: ${located.exe} (${located.source})`);
  console.log(`[${tag}] platform ${process.platform}/${process.arch}, node ${process.version}, CDP ${fixture.HAS_CDP ? 'yes' : 'no'}, slow suites ${fixture.SLOW ? 'ON' : 'off (OPENFILE_E2E_SLOW=1 turns them on)'}, multicast loopback ${multicast} (not needed: peers use Connect by IP on 127.0.0.1)`);
  console.log(`[${tag}] suites: ${files.map((f) => f.replace(/\.test\.js$/, '')).join(', ')}; temp ${tmp}; artifacts ${out}`);

  const mocha = new Mocha({ ui: 'bdd', reporter: 'spec', timeout: 300_000, slow: 20_000, color: !!process.stdout.isTTY, ...(process.env.OPENFILE_E2E_GREP ? { grep: process.env.OPENFILE_E2E_GREP } : {}) });
  for (const f of files) mocha.addFile(path.join(compiled, f));
  await mocha.loadFilesAsync();

  const t0 = Date.now();
  const stats = await new Promise((resolve) => {
    const runner = mocha.run(() => resolve(runner.stats));
  });
  const secs = Math.round((Date.now() - t0) / 1000);

  const skips = fixture.SKIPS;
  const byReason = new Map();
  for (const s of skips) byReason.set(s.reason, [...(byReason.get(s.reason) || []), s.where]);
  if (byReason.size) {
    console.log(`\n[${tag}] skipped, with reasons:`);
    for (const [reason, where] of byReason) console.log(`  - ${reason}\n      ${[...new Set(where)].join('; ')}`);
  }
  const ran = stats.passes + stats.failures;
  const summary = `${stats.passes} passing, ${stats.failures} failing, ${stats.pending} skipped (${secs}s, ${path.basename(located.exe)}, ${process.platform})`;
  fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify({ editor: located.exe, platform: process.platform, slow: fixture.SLOW, cdp: fixture.HAS_CDP, multicast, ...stats, skips }, null, 2));

  // Anything still running from this run's temp directory is a leak: say so, then kill it.
  const leaked = launch.pidsMatching(tmp).length;
  cleanup();
  if (leaked) console.error(`[${tag}] warning: ${leaked} process(es) were still running from the run's temp dir and were killed`);

  if (ran === 0) {
    console.error(`[${tag}] failed: no test ran (${summary}).`);
    return 1;
  }
  console.log(`[${tag}] ${summary}`);
  return stats.failures > 0 ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`[${tag}] failed:`, e && e.stack ? e.stack : e);
    process.exit(1);
  },
);
