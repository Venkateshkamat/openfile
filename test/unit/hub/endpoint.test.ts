import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'mocha';
import {
  computeHubId,
  EndpointError,
  resolveEndpoint,
  SOCKET_PATH_MAX_BYTES,
  type DirStat,
  type EndpointEnv,
  type EndpointFs,
} from '../../../src/hub/endpoint';
import { IS_WIN, makeSandbox } from './util';

interface Node {
  type: 'dir' | 'symlink' | 'file';
  uid: number;
  mode: number;
}

/** In-memory fs implementing exactly the calls endpoint.ts makes. */
function fakeFs(initial: Record<string, Node> = {}, opts: { createMode?: number; uid?: number } = {}) {
  const nodes = new Map<string, Node>(Object.entries(initial));
  const log: string[] = [];
  const fsImpl: EndpointFs = {
    mkdirSync(p, o) {
      log.push(`mkdir ${p} ${o.mode?.toString(8) ?? '-'}`);
      if (nodes.has(p)) return undefined;
      nodes.set(p, { type: 'dir', uid: opts.uid ?? 1000, mode: opts.createMode ?? o.mode ?? 0o755 });
      return p;
    },
    lstatSync(p): DirStat {
      const n = nodes.get(p);
      if (!n) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return { isSymbolicLink: () => n.type === 'symlink', isDirectory: () => n.type === 'dir', uid: n.uid, mode: n.mode };
    },
    chmodSync(p, mode) {
      log.push(`chmod ${p} ${mode.toString(8)}`);
      const n = nodes.get(p);
      if (n) n.mode = mode;
    },
  };
  return { fsImpl, nodes, log };
}

function env(over: Partial<EndpointEnv> & { fsImpl?: EndpointFs }): Partial<EndpointEnv> {
  return {
    platform: 'linux',
    env: {},
    tmpdir: () => '/tmp',
    homedir: () => '/home/sam',
    getuid: () => 1000,
    ...over,
    fs: over.fsImpl ?? over.fs,
  };
}

describe('hub endpoint (spec 3.1)', () => {
  it('hubId is the first 12 hex of sha256(appName NUL globalStoragePath)', () => {
    const id = computeHubId('Visual Studio Code', '/x/globalStorage/venkateshkamat.openfile');
    assert.match(id, /^[0-9a-f]{12}$/);
    assert.equal(id, computeHubId('Visual Studio Code', '/x/globalStorage/venkateshkamat.openfile'));
    assert.notEqual(id, computeHubId('Cursor', '/x/globalStorage/venkateshkamat.openfile'));
    assert.notEqual(id, computeHubId('Visual Studio Code', '/y/globalStorage/venkateshkamat.openfile'));
    // the NUL separator prevents ('a','bc') colliding with ('ab','c')
    assert.notEqual(computeHubId('a', 'bc'), computeHubId('ab', 'c'));
  });

  it('known answer for the hubId', () => {
    // sha256("app\0/store") first 12 hex, computed independently with node:crypto
    const expected = require('node:crypto').createHash('sha256').update('app\0/store').digest('hex').slice(0, 12);
    assert.equal(computeHubId('app', '/store'), expected);
  });

  it('Linux: uses $XDG_RUNTIME_DIR/openfile when set and absolute, creating it 0700', () => {
    const { fsImpl, nodes, log } = fakeFs();
    const ep = resolveEndpoint('app', '/store', env({ fsImpl, env: { XDG_RUNTIME_DIR: '/run/user/1000' } }));
    assert.equal(ep.kind, 'unix');
    assert.equal(ep.dir, '/run/user/1000/openfile');
    assert.equal(ep.addressFor(0), `/run/user/1000/openfile/of-${ep.hubId}.sock`);
    assert.equal(ep.addressFor(2), `/run/user/1000/openfile/of-${ep.hubId}-2.sock`);
    assert.equal(ep.lockPath, `/run/user/1000/openfile/of-${ep.hubId}.lock`);
    assert.equal(nodes.get('/run/user/1000/openfile')!.mode & 0o777, 0o700);
    assert.ok(log.some((l) => l.startsWith('mkdir /run/user/1000/openfile 700')));
  });

  it('Linux without XDG_RUNTIME_DIR: ${XDG_CACHE_HOME:-~/.cache}/openfile-ipc, never os.tmpdir() first', () => {
    const a = fakeFs();
    assert.equal(resolveEndpoint('app', '/store', env({ fsImpl: a.fsImpl })).dir, '/home/sam/.cache/openfile-ipc');
    const b = fakeFs();
    assert.equal(
      resolveEndpoint('app', '/store', env({ fsImpl: b.fsImpl, env: { XDG_CACHE_HOME: '/var/cache/sam' } })).dir,
      '/var/cache/sam/openfile-ipc',
    );
    const c = fakeFs();
    assert.equal(
      resolveEndpoint('app', '/store', env({ fsImpl: c.fsImpl, env: { XDG_CACHE_HOME: 'relative' } })).dir,
      '/home/sam/.cache/openfile-ipc',
      'a relative XDG_CACHE_HOME is ignored',
    );
  });

  it('macOS: ~/Library/Caches/openfile-ipc (XDG_RUNTIME_DIR is not used)', () => {
    const { fsImpl } = fakeFs();
    const ep = resolveEndpoint('app', '/store', env({ fsImpl, platform: 'darwin', env: { XDG_RUNTIME_DIR: '/run/user/1000' } }));
    assert.equal(ep.dir, '/home/sam/Library/Caches/openfile-ipc');
  });

  it('os.tmpdir()/openfile-<uid> is the LAST resort, after ~/.openfile-ipc', () => {
    const { fsImpl } = fakeFs(
      {
        '/home/sam/.cache/openfile-ipc': { type: 'symlink', uid: 4242, mode: 0o700 },
        '/home/sam/.openfile-ipc': { type: 'dir', uid: 4242, mode: 0o755 },
      },
      { uid: 4242 },
    );
    const ep = resolveEndpoint('app', '/store', env({ fsImpl, getuid: () => 4242 }));
    assert.equal(ep.dir, '/tmp/openfile-4242');
    assert.equal(ep.rejected.length, 2);
  });

  it('ignores an empty or relative XDG_RUNTIME_DIR', () => {
    for (const x of ['', 'relative/dir', '.']) {
      const { fsImpl } = fakeFs();
      const ep = resolveEndpoint('app', '/store', env({ fsImpl, env: { XDG_RUNTIME_DIR: x } }));
      assert.equal(ep.dir, '/home/sam/.cache/openfile-ipc', `XDG=${JSON.stringify(x)}`);
    }
  });

  it('chmods a directory it just created if the umask weakened it', () => {
    const { fsImpl, nodes, log } = fakeFs({}, { createMode: 0o755 });
    const ep = resolveEndpoint('app', '/store', env({ fsImpl }));
    assert.equal(ep.dir, '/home/sam/.cache/openfile-ipc');
    assert.equal(nodes.get('/home/sam/.cache/openfile-ipc')!.mode, 0o700);
    assert.ok(log.some((l) => l.startsWith('chmod /home/sam/.cache/openfile-ipc 700')));
  });

  it('never chmods an existing directory (a wrong mode is rejected instead)', () => {
    const { fsImpl, nodes, log } = fakeFs({ '/home/sam/.cache/openfile-ipc': { type: 'dir', uid: 1000, mode: 0o755 } });
    const ep = resolveEndpoint('app', '/store', env({ fsImpl }));
    assert.equal(ep.dir, '/home/sam/.openfile-ipc');
    assert.equal(nodes.get('/home/sam/.cache/openfile-ipc')!.mode, 0o755);
    assert.ok(!log.some((l) => l.startsWith('chmod /home/sam/.cache/openfile-ipc')));
    assert.match(ep.rejected[0]!, /mode 755/);
  });

  it('accepts an existing correct directory', () => {
    const { fsImpl } = fakeFs({ '/home/sam/.cache/openfile-ipc': { type: 'dir', uid: 1000, mode: 0o40700 } });
    const ep = resolveEndpoint('app', '/store', env({ fsImpl }));
    assert.equal(ep.dir, '/home/sam/.cache/openfile-ipc');
    assert.deepEqual(ep.rejected, []);
  });

  it('rejects a symlinked directory and uses the next one', () => {
    const { fsImpl } = fakeFs({ '/home/sam/.cache/openfile-ipc': { type: 'symlink', uid: 1000, mode: 0o700 } });
    const ep = resolveEndpoint('app', '/store', env({ fsImpl }));
    assert.equal(ep.dir, '/home/sam/.openfile-ipc');
    assert.match(ep.rejected[0]!, /symlink/);
  });

  it('rejects a foreign-owned directory', () => {
    const { fsImpl } = fakeFs({ '/home/sam/.cache/openfile-ipc': { type: 'dir', uid: 0, mode: 0o700 } });
    const ep = resolveEndpoint('app', '/store', env({ fsImpl }));
    assert.equal(ep.dir, '/home/sam/.openfile-ipc');
    assert.match(ep.rejected[0]!, /owned by uid 0/);
  });

  it('rejects a path that is a regular file', () => {
    const { fsImpl } = fakeFs({ '/home/sam/.cache/openfile-ipc': { type: 'file', uid: 1000, mode: 0o700 } });
    const ep = resolveEndpoint('app', '/store', env({ fsImpl }));
    assert.equal(ep.dir, '/home/sam/.openfile-ipc');
    assert.match(ep.rejected[0]!, /not a directory/);
  });

  it('applies the same checks to every candidate and throws when nothing is safe', () => {
    const { fsImpl } = fakeFs({
      '/home/sam/.cache/openfile-ipc': { type: 'symlink', uid: 1000, mode: 0o700 },
      '/home/sam/.openfile-ipc': { type: 'dir', uid: 1000, mode: 0o777 },
      '/tmp/openfile-1000': { type: 'dir', uid: 0, mode: 0o700 },
    });
    assert.throws(
      () => resolveEndpoint('app', '/store', env({ fsImpl })),
      (e: unknown) => e instanceof EndpointError && e.code === 'no-socket-dir' && e.details.length === 3,
    );
  });

  it('falls back to the next directory when the socket path would exceed 100 bytes', () => {
    const longHome = '/h/' + 'x'.repeat(80);
    const { fsImpl } = fakeFs();
    const ep = resolveEndpoint('app', '/store', env({ fsImpl, homedir: () => longHome }));
    assert.equal(ep.dir, '/tmp/openfile-1000');
    assert.match(ep.rejected[0]!, /exceed 100 bytes/);
    assert.ok(Buffer.byteLength(ep.addressFor(3)) <= SOCKET_PATH_MAX_BYTES);
  });

  it('the length check counts bytes, not characters', () => {
    // 'é' is 2 bytes: 34 of them fit as characters but not as bytes
    const home = '/h/' + 'é'.repeat(34);
    const { fsImpl } = fakeFs();
    const ep = resolveEndpoint('app', '/store', env({ fsImpl, homedir: () => home }));
    assert.equal(ep.dir, '/tmp/openfile-1000');
  });

  it('the length check uses the longest generation so every window agrees on the directory', () => {
    let home = '';
    for (let n = 1; n < 100; n++) {
      const h = '/t/' + 'y'.repeat(n);
      const dir = path.join(h, '.cache', 'openfile-ipc');
      const g0 = Buffer.byteLength(path.join(dir, `of-${'0'.repeat(12)}.sock`));
      const g3 = Buffer.byteLength(path.join(dir, `of-${'0'.repeat(12)}-3.sock`));
      if (g0 <= 100 && g3 > 100) {
        home = h;
        break;
      }
    }
    assert.ok(home, 'could not size a boundary directory');
    const { fsImpl } = fakeFs();
    const ep = resolveEndpoint('app', '/store', env({ fsImpl, homedir: () => home }));
    assert.notEqual(ep.dir, path.join(home, '.cache', 'openfile-ipc'), 'generation 0 would fit, generation 3 does not');
    assert.match(ep.rejected[0]!, /exceed 100 bytes/);
  });

  it('rejects out-of-range generations', () => {
    const { fsImpl } = fakeFs();
    const ep = resolveEndpoint('app', '/store', env({ fsImpl }));
    for (const g of [-1, 4, 1.5, NaN]) assert.throws(() => ep.addressFor(g), EndpointError);
    for (const g of [0, 1, 2, 3]) assert.doesNotThrow(() => ep.addressFor(g));
  });

  it('Windows: named pipe with generation suffix and the lock in globalStorage', () => {
    const { fsImpl, log } = fakeFs();
    const ep = resolveEndpoint('app', 'C:\\Users\\sam\\gs', env({ fsImpl, platform: 'win32', getuid: () => undefined }));
    assert.equal(ep.kind, 'pipe');
    assert.equal(ep.addressFor(0), `\\\\.\\pipe\\openfile-${ep.hubId}`);
    assert.equal(ep.addressFor(3), `\\\\.\\pipe\\openfile-${ep.hubId}-3`);
    assert.equal(ep.dir, undefined);
    assert.equal(ep.lockPath, `C:\\Users\\sam\\gs\\of-${ep.hubId}.lock`);
    assert.ok(log.some((l) => l.startsWith('mkdir C:\\Users\\sam\\gs')));
  });

  describe('real file system', () => {
    it('creates the socket directory with mode 0700', function () {
      if (IS_WIN) return this.skip();
      const sb = makeSandbox();
      try {
        const ep = resolveEndpoint('app', sb.storage, sb.env);
        const st = fs.lstatSync(ep.dir!);
        assert.ok(st.isDirectory());
        assert.equal(st.mode & 0o777, 0o700);
        assert.equal(st.uid, process.getuid!());
        // idempotent
        assert.equal(resolveEndpoint('app', sb.storage, sb.env).dir, ep.dir);
      } finally {
        sb.cleanup();
      }
    });

    it('rejects a real symlink planted at the socket directory', function () {
      if (IS_WIN) return this.skip();
      const sb = makeSandbox();
      try {
        const target = path.join(sb.root, 'attacker');
        fs.mkdirSync(target, { mode: 0o700 });
        const first = resolveEndpoint('app', sb.storage, sb.env).dir!;
        fs.rmSync(first, { recursive: true });
        fs.symlinkSync(target, first);
        const ep = resolveEndpoint('app', sb.storage, sb.env);
        assert.notEqual(ep.dir, first);
        assert.match(ep.rejected[0]!, /symlink/);
        assert.deepEqual(fs.readdirSync(target), []); // nothing was written through the link
      } finally {
        sb.cleanup();
      }
    });

    it('rejects a real group/other-accessible directory without chmod-ing it', function () {
      if (IS_WIN) return this.skip();
      const sb = makeSandbox();
      try {
        const first = resolveEndpoint('app', sb.storage, sb.env).dir!;
        fs.chmodSync(first, 0o755);
        const ep = resolveEndpoint('app', sb.storage, sb.env);
        assert.notEqual(ep.dir, first);
        assert.equal(fs.lstatSync(first).mode & 0o777, 0o755, 'must not be chmod-ed');
      } finally {
        sb.cleanup();
      }
    });

    it('Windows: nothing but globalStorage is touched', function () {
      if (!IS_WIN) return this.skip();
      const sb = makeSandbox();
      try {
        const ep = resolveEndpoint('app', sb.storage, sb.env);
        assert.equal(ep.kind, 'pipe');
        assert.match(ep.addressFor(0), /^\\\\\.\\pipe\\openfile-[0-9a-f]{12}$/);
        assert.equal(path.dirname(ep.lockPath), sb.storage);
      } finally {
        sb.cleanup();
      }
    });
  });
});
