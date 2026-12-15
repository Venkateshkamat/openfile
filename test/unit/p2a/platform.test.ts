import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import {
  WINDOWS_DOWNLOADS_GUID,
  WINDOWS_SHELL_FOLDERS_KEY,
  ZONE_IDENTIFIER_CONTENT,
  cleanComputerName,
  editorLabel,
  freeSpaceBytes,
  getComputerName,
  getOwnIPv4s,
  markMotw,
  markQuarantine,
  osLabel,
  parseRegQueryValue,
  parseXdgDownloadDir,
  quarantineValue,
  resolveDownloadsDir,
  resolveSaveLocation,
  type ExecFn,
  type PlatformFs,
} from '../../../src/core/platform';

interface ExecCall {
  file: string;
  args: readonly string[];
  timeoutMs: number;
}

function fakeExec(result: string | Error | ((c: ExecCall) => string)): { exec: ExecFn; calls: ExecCall[] } {
  const calls: ExecCall[] = [];
  const exec: ExecFn = async (file, args, opts) => {
    const c = { file, args, timeoutMs: opts.timeoutMs };
    calls.push(c);
    if (result instanceof Error) throw result;
    return { stdout: typeof result === 'function' ? result(c) : result };
  };
  return { exec, calls };
}

const enoent = (): Error => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

function fsWith(files: Record<string, string>, reads: string[] = []): PlatformFs {
  return {
    readFile: (async (p: string) => {
      reads.push(p);
      if (p in files) return files[p];
      throw enoent();
    }) as PlatformFs['readFile'],
    writeFile: (async () => undefined) as PlatformFs['writeFile'],
    statfs: (async () => ({ bavail: 0, bsize: 0 })) as unknown as PlatformFs['statfs'],
  };
}

const reg = (value: string, type = 'REG_EXPAND_SZ'): string =>
  `\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders\r\n    ${WINDOWS_DOWNLOADS_GUID}    ${type}    ${value}\r\n\r\n`;

describe('p2a platform: Downloads folder (spec section 7)', () => {
  it('macOS: ~/Downloads, nothing spawned', async () => {
    const { exec, calls } = fakeExec('x');
    const d = await resolveDownloadsDir({ platform: 'darwin', homedir: () => '/Users/sam', exec });
    assert.equal(d, '/Users/sam/Downloads');
    assert.equal(calls.length, 0);
  });

  it('Windows: reads the Downloads GUID with reg query and expands %VAR%', async () => {
    const { exec, calls } = fakeExec(reg('%USERPROFILE%\\Downloads'));
    const d = await resolveDownloadsDir({
      platform: 'win32',
      env: { USERPROFILE: 'C:\\Users\\Sam' },
      homedir: () => 'C:\\Users\\Fallback',
      exec,
    });
    assert.equal(d, 'C:\\Users\\Sam\\Downloads');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.file, 'reg');
    assert.deepEqual(calls[0]!.args, ['query', WINDOWS_SHELL_FOLDERS_KEY, '/v', WINDOWS_DOWNLOADS_GUID]);
    assert.equal(WINDOWS_DOWNLOADS_GUID, '{374DE290-123F-4565-9164-39C4925E467B}');
    assert.equal(WINDOWS_SHELL_FOLDERS_KEY, 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders');
    assert.ok(calls[0]!.timeoutMs > 0);
  });

  it('Windows: a redirected Downloads folder (absolute REG_SZ) and case-insensitive env names', async () => {
    const a = await resolveDownloadsDir({ platform: 'win32', env: {}, exec: fakeExec(reg('D:\\Downloads', 'REG_SZ')).exec });
    assert.equal(a, 'D:\\Downloads');
    const b = await resolveDownloadsDir({
      platform: 'win32',
      env: { OneDrive: 'C:\\Users\\Sam\\OneDrive' },
      exec: fakeExec(reg('%ONEDRIVE%\\Downloads')).exec,
    });
    assert.equal(b, 'C:\\Users\\Sam\\OneDrive\\Downloads');
  });

  it('Windows: falls back to %USERPROFILE%\\Downloads on reg failure, unparsable output, unknown variables or relative values', async () => {
    const env = { USERPROFILE: 'C:\\Users\\Sam' };
    const want = 'C:\\Users\\Sam\\Downloads';
    for (const result of [new Error('exit 1'), 'ERROR: The system was unable to find the specified registry key', reg('%NOPE%\\Downloads'), reg('Downloads'), reg('\\rooted')]) {
      const d = await resolveDownloadsDir({ platform: 'win32', env, homedir: () => 'C:\\H', exec: fakeExec(result).exec });
      assert.equal(d, want);
    }
    const noProfile = await resolveDownloadsDir({ platform: 'win32', env: {}, homedir: () => 'C:\\Users\\H', exec: fakeExec(new Error('x')).exec });
    assert.equal(noProfile, 'C:\\Users\\H\\Downloads');
  });

  it('parseRegQueryValue picks the data after the REG_* type', () => {
    assert.equal(parseRegQueryValue(reg('%USERPROFILE%\\Downloads')), '%USERPROFILE%\\Downloads');
    assert.equal(parseRegQueryValue(reg('C:\\My Files\\Down loads', 'REG_SZ')), 'C:\\My Files\\Down loads');
    assert.equal(parseRegQueryValue(''), undefined);
  });

  it('Linux: XDG_DOWNLOAD_DIR from ~/.config/user-dirs.dirs with $HOME expanded', async () => {
    const reads: string[] = [];
    const fs = fsWith({ '/home/sam/.config/user-dirs.dirs': '# comment\nXDG_DESKTOP_DIR="$HOME/Desktop"\nXDG_DOWNLOAD_DIR="$HOME/Descargas"\n' }, reads);
    const d = await resolveDownloadsDir({ platform: 'linux', env: {}, homedir: () => '/home/sam', fs });
    assert.equal(d, '/home/sam/Descargas');
    assert.deepEqual(reads, ['/home/sam/.config/user-dirs.dirs']);
  });

  it('Linux: honors an absolute XDG_CONFIG_HOME, ignores a relative one', async () => {
    const reads: string[] = [];
    const fs = fsWith({ '/cfg/user-dirs.dirs': 'XDG_DOWNLOAD_DIR="/data/dl"\n' }, reads);
    assert.equal(await resolveDownloadsDir({ platform: 'linux', env: { XDG_CONFIG_HOME: '/cfg' }, homedir: () => '/home/sam', fs }), '/data/dl');
    reads.length = 0;
    const d = await resolveDownloadsDir({ platform: 'linux', env: { XDG_CONFIG_HOME: 'rel' }, homedir: () => '/home/sam', fs });
    assert.equal(d, '/home/sam/Downloads');
    assert.deepEqual(reads, ['/home/sam/.config/user-dirs.dirs']);
  });

  it('Linux: falls back to ~/Downloads when the file is missing, has no entry, or the value is not absolute', async () => {
    const home = () => '/home/sam';
    const p = '/home/sam/.config/user-dirs.dirs';
    for (const files of [{} as Record<string, string>, { [p]: 'XDG_DESKTOP_DIR="$HOME/Desktop"\n' }, { [p]: 'XDG_DOWNLOAD_DIR="Downloads"\n' }, { [p]: 'XDG_DOWNLOAD_DIR=\n' }]) {
      assert.equal(await resolveDownloadsDir({ platform: 'linux', env: {}, homedir: home, fs: fsWith(files) }), '/home/sam/Downloads');
    }
  });

  it('parseXdgDownloadDir handles quotes, ${HOME}, comments and trailing text', () => {
    assert.equal(parseXdgDownloadDir('XDG_DOWNLOAD_DIR="$HOME/Dl"', '/h'), '/h/Dl');
    assert.equal(parseXdgDownloadDir('XDG_DOWNLOAD_DIR="${HOME}/Dl"', '/h'), '/h/Dl');
    assert.equal(parseXdgDownloadDir("XDG_DOWNLOAD_DIR='/x/y'", '/h'), '/x/y');
    assert.equal(parseXdgDownloadDir('XDG_DOWNLOAD_DIR=/x/y # note', '/h'), '/x/y');
    assert.equal(parseXdgDownloadDir('# XDG_DOWNLOAD_DIR="/no"\nXDG_DOWNLOAD_DIR="/yes"', '/h'), '/yes');
    assert.equal(parseXdgDownloadDir('XDG_DOWNLOAD_DIR="$HOMER/x"', '/h'), '$HOMER/x', '$HOMER is not $HOME');
  });
});

describe('p2a platform: saveLocation', () => {
  const dl = '/home/sam/Downloads';
  const posix = { platform: 'linux' as const, homedir: () => '/home/sam' };

  it('empty or whitespace means Downloads without a warning', () => {
    assert.deepEqual(resolveSaveLocation('', dl, posix), { dir: dl, fellBack: false });
    assert.deepEqual(resolveSaveLocation('   ', dl, posix), { dir: dl, fellBack: false });
    assert.deepEqual(resolveSaveLocation(undefined, dl, posix), { dir: dl, fellBack: false });
  });

  it('expands ~ and ~/sub', () => {
    assert.equal(resolveSaveLocation('~', dl, posix).dir, '/home/sam');
    assert.equal(resolveSaveLocation('~/Files/In', dl, posix).dir, '/home/sam/Files/In');
  });

  it('absolute paths are normalized and used', () => {
    assert.deepEqual(resolveSaveLocation('/data//in/../recv/', dl, posix), { dir: '/data/recv', fellBack: false });
  });

  it('relative paths and ~user fall back to Downloads with a warning', () => {
    for (const s of ['recv', './recv', '../x', '~sam/x', 'C:\\x']) {
      const r = resolveSaveLocation(s, dl, posix);
      assert.equal(r.dir, dl, s);
      assert.equal(r.fellBack, true, s);
      assert.match(r.warning!, /saveLocation/);
    }
  });

  it('Windows: drive and UNC paths are absolute; ~\\ expands; rooted-without-drive and relative fall back', () => {
    const win = { platform: 'win32' as const, homedir: () => 'C:\\Users\\Sam' };
    const wdl = 'C:\\Users\\Sam\\Downloads';
    assert.equal(resolveSaveLocation('D:\\Recv', wdl, win).dir, 'D:\\Recv');
    assert.equal(resolveSaveLocation('D:/Recv/x', wdl, win).dir, 'D:\\Recv\\x');
    assert.equal(resolveSaveLocation('\\\\nas\\share\\in', wdl, win).dir, '\\\\nas\\share\\in');
    assert.equal(resolveSaveLocation('~\\Files', wdl, win).dir, 'C:\\Users\\Sam\\Files');
    assert.equal(resolveSaveLocation('~/Files', wdl, win).dir, 'C:\\Users\\Sam\\Files');
    for (const s of ['\\rooted', 'recv', '/unix/style']) {
      assert.equal(resolveSaveLocation(s, wdl, win).fellBack, true, s);
    }
  });
});

describe('p2a platform: computer name (spec section 1)', () => {
  it('macOS uses scutil --get ComputerName (trimmed)', async () => {
    const { exec, calls } = fakeExec("Sam\u2019s MacBook Pro\n");
    assert.equal(await getComputerName({ platform: 'darwin', exec, hostname: () => 'ignored.local' }), 'Sam\u2019s MacBook Pro');
    assert.equal(calls[0]!.file, 'scutil');
    assert.deepEqual(calls[0]!.args, ['--get', 'ComputerName']);
    assert.ok(calls[0]!.timeoutMs > 0);
  });

  it('macOS falls back to os.hostname() when scutil fails, times out, or prints nothing; .local is stripped', async () => {
    for (const result of [new Error('timeout'), '\n', '  ']) {
      const name = await getComputerName({ platform: 'darwin', exec: fakeExec(result).exec, hostname: () => 'Sams-Mac.local' });
      assert.equal(name, 'Sams-Mac');
    }
  });

  it('other platforms use os.hostname() and never spawn', async () => {
    const { exec, calls } = fakeExec('x');
    assert.equal(await getComputerName({ platform: 'linux', exec, hostname: () => 'thinkpad' }), 'thinkpad');
    assert.equal(await getComputerName({ platform: 'win32', exec, hostname: () => 'DESKTOP-1' }), 'DESKTOP-1');
    assert.equal(calls.length, 0);
  });

  it('strips a trailing .local (case-insensitive) only at the end', () => {
    assert.equal(cleanComputerName('Mac.LOCAL'), 'Mac');
    assert.equal(cleanComputerName('my.local.lan'), 'my.local.lan');
  });

  it('caps at 64 characters (code points) and removes control/bidi characters', () => {
    assert.equal(Array.from(cleanComputerName('\u{1F600}'.repeat(100))).length, 64);
    assert.equal(cleanComputerName('Ab\u202Ec\u0007d'), 'Abcd');
    assert.equal(cleanComputerName('x'.repeat(70)).length, 64);
  });

  it('never throws or returns empty', async () => {
    assert.equal(await getComputerName({ platform: 'linux', hostname: () => '' }), 'Computer');
    assert.equal(await getComputerName({ platform: 'linux', hostname: () => { throw new Error('boom'); } }), 'Computer');
  });
});

describe('p2a platform: own IPs, editor label, OS label', () => {
  it('own IPv4 list reuses the discovery interface filter', () => {
    const ips = getOwnIPv4s({
      networkInterfaces: () => ({
        lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
        en0: [
          { address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', internal: false },
          { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', internal: false },
          { address: '169.254.3.3', netmask: '255.255.0.0', family: 'IPv4', internal: false },
        ],
        utun2: [{ address: '100.64.0.2', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
        docker0: [{ address: '172.17.0.1', netmask: '255.255.0.0', family: 'IPv4', internal: false }],
        'vEthernet (WSL)': [{ address: '172.30.0.1', netmask: '255.255.240.0', family: 'IPv4', internal: false }],
        eth0: [{ address: '10.0.0.7', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
      }),
    });
    assert.deepEqual(ips, ['192.168.1.10', '10.0.0.7']);
  });

  it('maps vscode appName to VS Code / Cursor / raw', () => {
    assert.equal(editorLabel('Visual Studio Code'), 'VS Code');
    assert.equal(editorLabel('visual studio code'), 'VS Code');
    assert.equal(editorLabel('Cursor'), 'Cursor');
    assert.equal(editorLabel('VSCodium'), 'VSCodium');
    assert.equal(editorLabel('Visual Studio Code - Insiders'), 'Visual Studio Code - Insiders');
    assert.equal(editorLabel(''), 'Editor');
    assert.ok(Array.from(editorLabel('x'.repeat(80))).length <= 32);
  });

  it('osLabel fits the 16-character announce limit', () => {
    assert.equal(osLabel('darwin'), 'macOS');
    assert.equal(osLabel('win32'), 'Windows');
    assert.equal(osLabel('linux'), 'Linux');
    assert.ok(osLabel('freebsd').length <= 16);
  });
});

describe('p2a platform: marking received files (spec section 7)', () => {
  it('quarantine value is 0083;<hex unix seconds>;OpenFile;', () => {
    assert.equal(quarantineValue(1_700_000_000_999), `0083;${(1_700_000_000).toString(16)};OpenFile;`);
    assert.equal(quarantineValue(0), '0083;0;OpenFile;');
  });

  it('macOS: exactly one xattr -w -r spawn over the directory', async () => {
    const { exec, calls } = fakeExec('');
    const ok = await markQuarantine('/Users/sam/Downloads/.openfile-abc', { platform: 'darwin', exec, now: () => 1_700_000_000_000 });
    assert.equal(ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.file, 'xattr');
    assert.deepEqual(calls[0]!.args, ['-w', '-r', 'com.apple.quarantine', `0083;${(1_700_000_000).toString(16)};OpenFile;`, '/Users/sam/Downloads/.openfile-abc']);
  });

  it('macOS: a failure is logged, returned as false, never thrown', async () => {
    const logs: string[] = [];
    const ok = await markQuarantine('/x', { platform: 'darwin', exec: fakeExec(new Error('xattr: No such file')).exec, log: (m) => void logs.push(m) });
    assert.equal(ok, false);
    assert.equal(logs.length, 1);
  });

  it('other platforms: quarantine is skipped without spawning', async () => {
    const { exec, calls } = fakeExec('');
    assert.equal(await markQuarantine('/x', { platform: 'linux', exec }), false);
    assert.equal(await markQuarantine('C:\\x', { platform: 'win32', exec }), false);
    assert.equal(calls.length, 0);
  });

  it('Windows: writes <file>:Zone.Identifier with ZoneId=3 for each file and ignores per-file errors', async () => {
    const written = new Map<string, string>();
    const fs: PlatformFs = {
      ...fsWith({}),
      writeFile: (async (p: string, data: string) => {
        if (p.includes('bad')) throw new Error('EPERM');
        written.set(p, data);
      }) as PlatformFs['writeFile'],
    };
    const logs: string[] = [];
    const r = await markMotw(['C:\\t\\a.txt', 'C:\\t\\bad.txt', 'C:\\t\\sub\\c.txt'], { platform: 'win32', fs, log: (m) => void logs.push(m) });
    assert.deepEqual(r, { marked: 2, failed: 1 });
    assert.equal(written.get('C:\\t\\a.txt:Zone.Identifier'), '[ZoneTransfer]\r\nZoneId=3\r\n');
    assert.equal(ZONE_IDENTIFIER_CONTENT, '[ZoneTransfer]\r\nZoneId=3\r\n');
    assert.equal(written.size, 2);
    assert.equal(logs.length, 1);
  });

  it('Windows: marking is concurrency-bounded', async () => {
    let inFlight = 0;
    let max = 0;
    const fs: PlatformFs = {
      ...fsWith({}),
      writeFile: (async () => {
        inFlight++;
        max = Math.max(max, inFlight);
        await new Promise((r) => setImmediate(r));
        inFlight--;
      }) as PlatformFs['writeFile'],
    };
    const files = Array.from({ length: 40 }, (_, i) => `C:\\t\\f${i}`);
    const r = await markMotw(files, { platform: 'win32', fs });
    assert.equal(r.marked, 40);
    assert.ok(max <= 8 && max > 1, `max in flight ${max}`);
  });

  it('non-Windows: MOTW is a no-op; an empty list is fine', async () => {
    let called = false;
    const fs: PlatformFs = { ...fsWith({}), writeFile: (async () => void (called = true)) as PlatformFs['writeFile'] };
    assert.deepEqual(await markMotw(['/a'], { platform: 'darwin', fs }), { marked: 0, failed: 0 });
    assert.equal(called, false);
    assert.deepEqual(await markMotw([], { platform: 'win32', fs }), { marked: 0, failed: 0 });
  });
});

describe('p2a platform: free space', () => {
  it('is bavail * bsize', async () => {
    const fs: PlatformFs = { ...fsWith({}), statfs: (async () => ({ bavail: 1000, bsize: 4096 })) as unknown as PlatformFs['statfs'] };
    assert.equal(await freeSpaceBytes('/x', { fs }), 4_096_000);
  });

  it('statfs failure means unknown (undefined)', async () => {
    const fs: PlatformFs = { ...fsWith({}), statfs: (async () => { throw new Error('ENOSYS'); }) as PlatformFs['statfs'] };
    assert.equal(await freeSpaceBytes('/x', { fs }), undefined);
  });

  it('works against the real filesystem', async () => {
    const n = await freeSpaceBytes(process.cwd());
    assert.ok(n === undefined || n > 0);
  });
});

describe('p2a platform: import safety', () => {
  it('importing the module spawns nothing', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const cp = require('node:child_process') as typeof import('node:child_process');
    const orig = cp.execFile;
    let spawned = 0;
    (cp as { execFile: unknown }).execFile = (): never => {
      spawned++;
      throw new Error('spawn at import');
    };
    try {
      const modPath = require.resolve('../../../src/core/platform');
      delete require.cache[modPath];
      require(modPath);
    } finally {
      (cp as { execFile: unknown }).execFile = orig;
    }
    assert.equal(spawned, 0);
  });
});
