// Phase 2c validation: the headless peer CLI as a real child process (every command, hostile stdin, env vars,
// clean exit) and the idle CPU budget measured in a child (spec 2 and 10).

import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import { cleanup, makeTmp } from '../p2c/helpers';

const PEER = path.resolve(__dirname, '../../peer/peer.js');
const CPU_CHILD = path.resolve(__dirname, 'p2c-cpu-child.js');

interface Cli {
  child: ChildProcessWithoutNullStreams;
  events: Array<Record<string, unknown>>;
  raw: string[];
  stderr: string[];
  exited: Promise<number | null>;
  send(line: string | Buffer): void;
  until(pred: (e: Record<string, unknown>) => boolean, what: string, ms?: number): Promise<Record<string, unknown>>;
}

const live: ChildProcessWithoutNullStreams[] = [];
afterEach(async () => {
  for (const c of live.splice(0)) c.kill('SIGKILL');
  await cleanup();
});

function startCli(args: string[], env: Record<string, string> = {}): Cli {
  const child = spawn(process.execPath, [PEER, ...args], { env: { ...process.env, OPENFILE_PEER_LOOPBACK: '1', OPENFILE_PEER_DISCOVERY_PORT: '0', ...env }, stdio: 'pipe' });
  live.push(child);
  const events: Array<Record<string, unknown>> = [];
  const raw: string[] = [];
  const stderr: string[] = [];
  const waiters: Array<() => void> = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d: string) => {
    buf += d;
    let i: number;
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      raw.push(line);
      try {
        events.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        events.push({ event: 'NOT-JSON', line });
      }
      for (const w of [...waiters]) w();
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d: string) => stderr.push(d));
  child.stdin.on('error', () => undefined);
  const exited = new Promise<number | null>((res) => child.once('exit', (code) => res(code)));
  return {
    child,
    events,
    raw,
    stderr,
    exited,
    send: (l) => void child.stdin.write(Buffer.isBuffer(l) ? l : `${l}\n`),
    until: (pred, what, ms = 10_000) =>
      new Promise((resolve, reject) => {
        const check = (): boolean => {
          const e = events.find(pred);
          if (e) {
            resolve(e);
            return true;
          }
          return false;
        };
        if (check()) return;
        const t = setTimeout(() => reject(new Error(`timed out waiting for ${what}; got ${raw.slice(-5).join(' | ')}`)), ms);
        const w = (): void => {
          if (check()) {
            clearTimeout(t);
            waiters.splice(waiters.indexOf(w), 1);
          }
        };
        waiters.push(w);
      }),
  };
}

describe('p2c validation: the headless peer CLI (real process)', function () {
  this.timeout(60_000);

  it('env var equivalents work for every flag, and a flag beats the env var', async () => {
    const dir = makeTmp('ofcli');
    const cli = startCli([], {
      OPENFILE_PEER_STORAGE: dir,
      OPENFILE_PEER_NAME: 'EnvName',
      OPENFILE_PEER_EDITOR: 'EnvEditor',
      OPENFILE_PEER_COMPUTER_NAME: 'EnvHost',
      OPENFILE_PEER_SAVE_LOCATION: path.join(dir, 'inbox'),
      OPENFILE_PEER_AUTO: 'accept',
      OPENFILE_PEER_HUB_ID: 'envhub',
    });
    const ready = await cli.until((e) => e.event === 'ready', 'ready');
    assert.equal(ready.name, 'EnvName');
    assert.equal(ready.online, true);
    assert.equal(ready.storage, dir);
    assert.equal(ready.saveLocation, path.join(dir, 'inbox'));
    cli.send('{"cmd":"snapshot","id":1}');
    const snap = await cli.until((e) => e.event === 'reply' && e.id === 1, 'snapshot');
    const s = (snap.result as { snapshot: { self: { editor: string; host: string }; link: { hubId: string } } }).snapshot;
    assert.equal(s.self.editor, 'EnvEditor');
    assert.equal(s.self.host, 'EnvHost');
    assert.equal(s.link.hubId, 'envhub');
    cli.send('{"cmd":"policy","id":2}');
    const pol = await cli.until((e) => e.event === 'reply' && e.id === 2, 'policy');
    assert.equal((pol.result as { policy: { prompt: string } }).policy.prompt, 'accept');
    cli.send('{"cmd":"quit"}');
    assert.equal(await cli.exited, 0);

    // flag wins over env
    const dir2 = makeTmp('ofcli');
    const cli2 = startCli(['--storage', dir2, '--name', 'FlagName'], { OPENFILE_PEER_NAME: 'EnvName' });
    assert.equal((await cli2.until((e) => e.event === 'ready', 'ready')).name, 'FlagName');
    cli2.child.stdin.end();
    assert.equal(await cli2.exited, 0);
  });

  it('every command answers, hostile / malformed lines never crash it, and quit exits 0 with no temp or socket leftovers', async () => {
    const dir = makeTmp('ofcli');
    const cli = startCli(['--storage', dir]);
    await cli.until((e) => e.event === 'ready', 'ready');
    const bad: Array<string | Buffer> = [
      'garbage',
      '[]',
      'null',
      '"str"',
      '123',
      '{',
      '{"cmd":5}',
      '{"cmd":null}',
      '{}',
      '{"cmd":"nope"}',
      '{"cmd":"send"}',
      '{"cmd":"send","peer":"x","paths":"no"}',
      '{"cmd":"send","peer":5}',
      '{"cmd":"connect"}',
      '{"cmd":"connect","ip":"999.1.1.1"}',
      '{"cmd":"name","name":{"a":1}}',
      '{"cmd":"forget","peer":"x"}',
      '{"cmd":"cancel"}',
      '{"cmd":"__proto__","id":1}',
      '{"__proto__":{"cmd":"quit"}}',
      Buffer.from([0xff, 0xfe, 0xc0, 0x80, 0x0a]),
      Buffer.from('{"cmd":"peers","x":"' + 'a'.repeat(2_000_000) + '"}\n'),
      '\u0000\u0001\u0002',
    ];
    for (const b of bad) cli.send(b);
    // commands that must work
    const good: Array<[string, Record<string, unknown>]> = [
      ['peers', {}],
      ['snapshot', {}],
      ['refresh', {}],
      ['visible', { visible: true, focused: true }],
      ['visible', { visible: false }],
      ['policy', { prompt: 'decline', confirm: 'no', delayMs: 5 }],
      ['name', { name: 'Renamed' }],
      ['discoverable', { on: false }],
      ['discoverable', { on: true }],
    ];
    good.forEach(([cmd, extra], i) => cli.send(JSON.stringify({ cmd, id: 1000 + i, ...extra })));
    for (let i = 0; i < good.length; i++) {
      const r = await cli.until((e) => e.event === 'reply' && e.id === 1000 + i, `reply to ${good[i]![0]}`);
      assert.equal(r.error, undefined, `${good[i]![0]}: ${String(r.error)}`);
    }
    assert.ok(cli.raw.every((l) => !l.includes('NOT-JSON')));
    assert.ok(cli.events.every((e) => e.event !== 'NOT-JSON'), 'stdout carries only JSON lines');
    assert.equal(cli.child.exitCode, null, 'still alive after all the garbage');
    assert.deepEqual(cli.stderr, []);
    cli.send('{"cmd":"quit","id":5000}');
    assert.equal(await cli.exited, 0);
    const all: string[] = [];
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        all.push(path.join(d, e.name));
        if (e.isDirectory()) walk(path.join(d, e.name));
      }
    };
    walk(dir);
    assert.deepEqual(all.filter((f) => /\.tmp-|\.openfile-|\.sock|\.lock/.test(f)), []);
  });

  it('[BUG][low] without --storage the CLI creates a temp dir (holding its identity key) and leaves it behind after quit', async () => {
    const tmp = makeTmp('ofcli-tmpdir');
    const cli = startCli([], { TMPDIR: tmp, TEMP: tmp, TMP: tmp }); // os.tmpdir(): TMPDIR on POSIX, TEMP/TMP on Windows
    const ready = await cli.until((e) => e.event === 'ready', 'ready');
    assert.ok(String(ready.storage).startsWith(tmp));
    cli.send('{"cmd":"quit"}');
    assert.equal(await cli.exited, 0);
    assert.deepEqual(fs.readdirSync(tmp), [], 'the CLI should remove the storage dir it created itself');
  });

  it('[BUG][low] invalid --policy values from stdin are accepted silently ("banana" becomes decline)', async () => {
    const dir = makeTmp('ofcli');
    const cli = startCli(['--storage', dir]);
    await cli.until((e) => e.event === 'ready', 'ready');
    cli.send('{"cmd":"policy","prompt":"banana","confirm":"perhaps","id":3}');
    const r = await cli.until((e) => e.event === 'reply' && e.id === 3, 'reply');
    const ok = (r.result as { ok?: boolean } | undefined)?.ok;
    assert.ok(r.error !== undefined || ok === false, 'a bad policy value must be rejected like the flags are');
    cli.send('{"cmd":"quit"}');
    await cli.exited;
  });

  it('stdin EOF ends the process cleanly (exit 0)', async () => {
    const dir = makeTmp('ofcli');
    const cli = startCli(['--storage', dir]);
    await cli.until((e) => e.event === 'ready', 'ready');
    cli.child.stdin.end();
    assert.equal(await cli.exited, 0);
  });

  it('bad flags exit non-zero with a message on stderr (no stack-trace spam on stdout)', async () => {
    for (const args of [['--nope'], ['--storage'], ['--auto', 'maybe'], ['positional']]) {
      const cli = startCli(args);
      const code = await cli.exited;
      assert.notEqual(code, 0, args.join(' '));
      assert.ok(cli.stderr.join('').length > 0);
      assert.deepEqual(cli.events, []);
    }
  });

  it('two CLIs: A discovers B by IP, sends a folder; B auto-accepts; the file lands in B\'s save location', async () => {
    const da = makeTmp('ofcli-a');
    const db = makeTmp('ofcli-b');
    const a = startCli(['--storage', da, '--name', 'Alice', '--auto', 'verify']);
    const b = startCli(['--storage', db, '--name', 'Bob', '--auto', 'accept']);
    const ra = await a.until((e) => e.event === 'ready', 'a ready');
    const rb = await b.until((e) => e.event === 'ready', 'b ready');
    a.send(JSON.stringify({ cmd: 'connect', ip: `127.0.0.1:${String(rb.discoveryPort)}`, id: 1 }));
    b.send(JSON.stringify({ cmd: 'connect', ip: `127.0.0.1:${String(ra.discoveryPort)}`, id: 1 }));
    await a.until((e) => e.event === 'peers' && Array.isArray(e.peers) && (e.peers as unknown[]).length === 1, 'a sees b');
    const src = makeTmp('ofsrc');
    fs.writeFileSync(path.join(src, 'hello.txt'), 'hi');
    a.send(JSON.stringify({ cmd: 'send', peer: 'Bob', paths: [path.join(src, 'hello.txt')], id: 2 }));
    const r = await a.until((e) => e.event === 'notice' && (e.notice as { kind: string; ok?: boolean }).kind === 'transfer-result', 'result', 20_000);
    assert.equal((r.notice as { ok: boolean }).ok, true);
    assert.equal(fs.readFileSync(path.join(db, 'received', 'hello.txt'), 'utf8'), 'hi');
    for (const c of [a, b]) {
      c.send('{"cmd":"quit"}');
      assert.equal(await c.exited, 0);
    }
  });
});

describe('p2c validation: idle CPU of a real process (spec 2 and 10)', function () {
  this.timeout(120_000);

  it('hidden: < 20 ms of CPU per 10 s; visible and focused (incl. the immediate query): < 50 ms per 10 s', async () => {
    const run = (mode: 'hidden' | 'visible'): Promise<{ totalMs: number; userMs: number; systemMs: number; online: boolean; handles: number }> =>
      new Promise((resolve, reject) => {
        const dir = makeTmp('ofcpu');
        // warm-up 12 s: V8's memory-reducer GC (~35 ms) fires ~8 s after start-up allocation and is not OpenFile's idle cost
        const c = spawn(process.execPath, [CPU_CHILD, JSON.stringify({ mode, warmupMs: 12_000, measureMs: 10_000, storage: dir })], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        c.stdout.on('data', (d: Buffer) => (out += d.toString()));
        c.stderr.on('data', (d: Buffer) => (err += d.toString()));
        c.on('exit', (code) => {
          if (code !== 0) return reject(new Error(`child exit ${code}: ${err}`));
          resolve(JSON.parse(out.trim().split('\n').pop()!) as never);
        });
        live.push(c as unknown as ChildProcessWithoutNullStreams);
      });
    const [hidden, visible] = await Promise.all([run('hidden'), run('visible')]);
    // eslint-disable-next-line no-console
    console.log(`      idle CPU over 10 s: hidden ${hidden.totalMs.toFixed(2)} ms (user ${hidden.userMs.toFixed(2)} + sys ${hidden.systemMs.toFixed(2)}), visible ${visible.totalMs.toFixed(2)} ms (user ${visible.userMs.toFixed(2)} + sys ${visible.systemMs.toFixed(2)})`);
    assert.equal(hidden.online, true);
    assert.ok(hidden.totalMs < 20, `hidden idle used ${hidden.totalMs} ms`);
    assert.ok(visible.totalMs < 50, `visible idle used ${visible.totalMs} ms`);
  });
});
