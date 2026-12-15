// Independent adversarial validation of Phase 2a platform.ts (spec sections 1, 6, 7 Destination/Marking).
// "[BUG][severity]" tests assert correct behaviour and currently FAIL. "[HAZARD]" tests pass and document risk.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'mocha';
import {
  WINDOWS_DOWNLOADS_GUID,
  WINDOWS_SHELL_FOLDERS_KEY,
  ZONE_IDENTIFIER_CONTENT,
  cleanComputerName,
  defaultExec,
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

const reg = (value: string, type = 'REG_EXPAND_SZ'): string =>
  `\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders\r\n    ${WINDOWS_DOWNLOADS_GUID}    ${type}    ${value}\r\n\r\n`;

const okExec = (stdout: string): ExecFn => async () => ({ stdout });
const failExec = (msg = 'boom'): ExecFn => async () => Promise.reject(new Error(msg));

const winDeps = (stdout: string | ExecFn, env: NodeJS.ProcessEnv = { USERPROFILE: 'C:\\Users\\me' }) => ({
  platform: 'win32' as const,
  env,
  homedir: () => 'C:\\Users\\homefallback',
  exec: typeof stdout === 'string' ? okExec(stdout) : stdout,
});

describe('p2a-validation platform: Downloads folder (spec section 7 Destination)', () => {
  it('macOS is ~/Downloads, regardless of env or files', async () => {
    assert.equal(await resolveDownloadsDir({ platform: 'darwin', homedir: () => '/Users/me', env: { XDG_DOWNLOAD_DIR: '/evil' } }), '/Users/me/Downloads');
  });

  it('Windows: REG_EXPAND_SZ with %USERPROFILE% (case-insensitive env, CRLF output, extra blank lines)', async () => {
    assert.equal(await resolveDownloadsDir(winDeps(reg('%USERPROFILE%\\Downloads'))), 'C:\\Users\\me\\Downloads');
    assert.equal(await resolveDownloadsDir(winDeps(reg('%UserProfile%\\Downloads'), { userprofile: 'C:\\Users\\lc' })), 'C:\\Users\\lc\\Downloads');
    assert.equal(await resolveDownloadsDir(winDeps(reg('%HOMEDRIVE%%HOMEPATH%\\Dl'), { HOMEDRIVE: 'D:', HOMEPATH: '\\u' })), 'D:\\u\\Dl');
    assert.equal(await resolveDownloadsDir(winDeps(reg('%USERPROFILE%\\Downloads'), { USERPROFILE: 'C:\\Users\\me\\' })), 'C:\\Users\\me\\Downloads');
  });

  it('Windows: plain REG_SZ, spaces, UNC, forward slashes, trailing blanks', async () => {
    assert.equal(await resolveDownloadsDir(winDeps(reg('D:\\My Downloads', 'REG_SZ'))), 'D:\\My Downloads');
    assert.equal(await resolveDownloadsDir(winDeps(reg('\\\\nas\\share\\dl', 'REG_SZ'))), '\\\\nas\\share\\dl');
    assert.equal(await resolveDownloadsDir(winDeps(reg('E:/Fwd/Slash', 'REG_SZ'))), 'E:\\Fwd\\Slash');
    assert.equal(await resolveDownloadsDir(winDeps(`    ${WINDOWS_DOWNLOADS_GUID}    REG_SZ    F:\\x   \r\n`)), 'F:\\x');
  });

  it('Windows: a value that expands to $-patterns is not mangled by String.replace special sequences', async () => {
    assert.equal(await resolveDownloadsDir(winDeps(reg('%USERPROFILE%\\Downloads'), { USERPROFILE: 'C:\\Users\\a$&b$$c$1' })), 'C:\\Users\\a$&b$$c$1\\Downloads');
  });

  it('Windows: missing/unset variable, relative, empty, junk, failing or hanging-then-rejecting exec all fall back to %USERPROFILE%\\Downloads', async () => {
    const fb = 'C:\\Users\\me\\Downloads';
    for (const out of [reg('%OneDrive%\\Downloads'), reg('Downloads', 'REG_SZ'), reg('\\Downloads', 'REG_SZ'), reg('C:Downloads', 'REG_SZ'), '', 'ERROR: The system was unable to find the specified registry key or value.', 'garbage\n\n', reg('')]) {
      assert.equal(await resolveDownloadsDir(winDeps(out)), fb, JSON.stringify(out));
    }
    assert.equal(await resolveDownloadsDir(winDeps(failExec())), fb);
    assert.equal(await resolveDownloadsDir(winDeps(reg('%USERPROFILE%\\Downloads'), {})), 'C:\\Users\\homefallback\\Downloads', 'no USERPROFILE: homedir()');
    assert.equal(await resolveDownloadsDir(winDeps(reg('%USERPROFILE%\\x'), { USERPROFILE: '' })), 'C:\\Users\\homefallback\\Downloads');
  });

  it('Windows: runs `reg query <key> /v <guid>` as an args array with the configured timeout', async () => {
    const calls: Array<{ file: string; args: readonly string[]; t: number }> = [];
    await resolveDownloadsDir(winDeps(async (file, args, o) => (calls.push({ file, args, t: o.timeoutMs }), { stdout: '' })));
    assert.deepEqual(calls, [{ file: 'reg', args: ['query', WINDOWS_SHELL_FOLDERS_KEY, '/v', WINDOWS_DOWNLOADS_GUID], t: 3000 }]);
    assert.equal(WINDOWS_DOWNLOADS_GUID, '{374DE290-123F-4565-9164-39C4925E467B}');
  });

  it('parseRegQueryValue ignores non-data lines and takes the first REG_* line', () => {
    assert.equal(parseRegQueryValue(reg('X:\\a b', 'REG_SZ')), 'X:\\a b');
    assert.equal(parseRegQueryValue('HKEY_CURRENT_USER\\x\n    NAME    REG_DWORD    0x1\n'), '0x1');
    assert.equal(parseRegQueryValue('End of search: 0 match(es) found.'), undefined);
  });

  const lin = (file: string | NodeJS.ErrnoException, env: NodeJS.ProcessEnv = {}, home = '/home/me') => ({
    platform: 'linux' as const,
    homedir: () => home,
    env,
    fs: {
      readFile: async (p: string) => {
        if (typeof file !== 'string') throw file;
        (lin as unknown as { last: string }).last = p;
        return file;
      },
    } as unknown as PlatformFs,
  });

  it('Linux: user-dirs.dirs variants (quotes, comments, $HOME, ${HOME}, spaces, CRLF)', async () => {
    const cases: Array<[string, string]> = [
      ['XDG_DOWNLOAD_DIR="$HOME/Downloads"\n', '/home/me/Downloads'],
      ['# comment\nXDG_DESKTOP_DIR="$HOME/Desktop"\nXDG_DOWNLOAD_DIR="$HOME/Téléchargements"\n', '/home/me/Téléchargements'],
      ["XDG_DOWNLOAD_DIR='/mnt/data/dl'\n", '/mnt/data/dl'],
      ['XDG_DOWNLOAD_DIR=/mnt/plain\n', '/mnt/plain'],
      ['XDG_DOWNLOAD_DIR="/mnt/with space/dl"\n', '/mnt/with space/dl'],
      ['XDG_DOWNLOAD_DIR="${HOME}/Dl"\n', '/home/me/Dl'],
      ['XDG_DOWNLOAD_DIR="/a" # trailing comment\n', '/a'],
      ['  XDG_DOWNLOAD_DIR="$HOME/Dl"  \r\n', '/home/me/Dl'],
      ['# XDG_DOWNLOAD_DIR="/commented/out"\n', '/home/me/Downloads'],
      ['XDG_DOWNLOAD_DIR="Downloads"\n', '/home/me/Downloads'],
      ['XDG_DOWNLOAD_DIR="$HOMEDIR/x"\n', '/home/me/Downloads'],
      ['XDG_DOWNLOAD_DIR=""\n', '/home/me/Downloads'],
      ['XDG_DOWNLOAD_DIR="/unterminated\n', '/home/me/Downloads'],
      ['XDG_DOWNLOAD_DIR=\n', '/home/me/Downloads'],
      ['XDG_DOWNLOAD_DIR="~/Dl"\n', '/home/me/Downloads'],
      ['XDG_DOWNLOAD_DIR="$HOME/a/../../../etc"\n', '/etc'],
      ['XDG_DOWNLOADS_DIR="/wrong/key"\n', '/home/me/Downloads'],
      ['', '/home/me/Downloads'],
    ];
    for (const [text, want] of cases) assert.equal(await resolveDownloadsDir(lin(text)), want, JSON.stringify(text));
  });

  it('Linux: reads ${XDG_CONFIG_HOME}/user-dirs.dirs only when XDG_CONFIG_HOME is absolute; read errors fall back', async () => {
    const seen: string[] = [];
    const mk = (env: NodeJS.ProcessEnv) => ({
      platform: 'linux' as const,
      homedir: () => '/home/me',
      env,
      fs: { readFile: async (p: string) => (seen.push(p), 'XDG_DOWNLOAD_DIR="/z"') } as unknown as PlatformFs,
    });
    await resolveDownloadsDir(mk({}));
    await resolveDownloadsDir(mk({ XDG_CONFIG_HOME: '/custom/cfg' }));
    await resolveDownloadsDir(mk({ XDG_CONFIG_HOME: 'relative/cfg' }));
    await resolveDownloadsDir(mk({ XDG_CONFIG_HOME: '' }));
    assert.deepEqual(seen, ['/home/me/.config/user-dirs.dirs', '/custom/cfg/user-dirs.dirs', '/home/me/.config/user-dirs.dirs', '/home/me/.config/user-dirs.dirs']);
    for (const code of ['ENOENT', 'EACCES', 'EISDIR']) {
      assert.equal(await resolveDownloadsDir(lin(Object.assign(new Error(code), { code }))), '/home/me/Downloads');
    }
  });

  it('[BUG][low] a home directory containing "$" sequences ($$, $&) is substituted literally into XDG_DOWNLOAD_DIR', async () => {
    assert.equal(await resolveDownloadsDir(lin('XDG_DOWNLOAD_DIR="$HOME/Downloads"', {}, '/home/us$$er')), '/home/us$$er/Downloads');
    assert.equal(parseXdgDownloadDir('XDG_DOWNLOAD_DIR="$HOME/d"', '/h/a$&b'), '/h/a$&b/d');
  });

  it('[HAZARD->FIXED] XDG_DOWNLOAD_DIR="$HOME" (the xdg-user-dirs way of saying "no downloads folder") falls back to ~/Downloads instead of the home directory itself', async () => {
    assert.equal(await resolveDownloadsDir(lin('XDG_DOWNLOAD_DIR="$HOME/"')), '/home/me/Downloads');
    assert.equal(await resolveDownloadsDir(lin('XDG_DOWNLOAD_DIR="$HOME"')), '/home/me/Downloads');
    assert.equal(await resolveDownloadsDir(lin('XDG_DOWNLOAD_DIR="/home/me//"')), '/home/me/Downloads');
    assert.equal(await resolveDownloadsDir(lin('XDG_DOWNLOAD_DIR="$HOME/Descargas"')), '/home/me/Descargas', 'a real subfolder is still honoured');
  });
});

describe('p2a-validation platform: openfile.saveLocation (spec section 7)', () => {
  const dl = '/Users/me/Downloads';
  const posix = { platform: 'darwin' as const, homedir: () => '/Users/me' };
  const win = { platform: 'win32' as const, homedir: () => 'C:\\Users\\me' };
  const wdl = 'C:\\Users\\me\\Downloads';

  it('empty / whitespace / undefined mean Downloads without a warning', () => {
    for (const s of [undefined, '', '   ', '\t\n']) assert.deepEqual(resolveSaveLocation(s, dl, posix), { dir: dl, fellBack: false });
  });

  it('posix: ~, ~/x, absolute with trailing slash(es), dot segments, root', () => {
    const t: Array<[string, string]> = [
      ['~', '/Users/me'],
      ['~/', '/Users/me'],
      ['~/Recv', '/Users/me/Recv'],
      ['~/a/b/', '/Users/me/a/b'],
      ['/data/dl/', '/data/dl'],
      ['/data//dl///', '/data/dl'],
      ['/data/x/../dl', '/data/dl'],
      ['/data/./dl', '/data/dl'],
      ['/', '/'],
      ['//', '/'],
      ['  /padded  ', '/padded'],
      ['/a/~/b', '/a/~/b'],
      ['/with space/ünï', '/with space/ünï'],
    ];
    for (const [s, want] of t) assert.deepEqual(resolveSaveLocation(s, dl, posix), { dir: want, fellBack: false }, s);
  });

  it('posix: relative, ~user, env-style, backslash and NUL values fall back to Downloads with a warning', () => {
    for (const s of ['Downloads', './x', '../x', '~root/x', '~~', '$HOME/x', '${env:HOME}/x', '%USERPROFILE%\\x', 'C:\\x', '~\\x', '/ok\u0000bad', 'file:///tmp/x']) {
      const r = resolveSaveLocation(s, dl, posix);
      assert.equal(r.fellBack, true, s);
      assert.equal(r.dir, dl, s);
      assert.match(r.warning ?? '', /saveLocation/, s);
    }
  });

  it('windows: drive, UNC, forward slashes, trailing separators, ~ expansion, long-path prefix', () => {
    const t: Array<[string, string]> = [
      ['C:\\', 'C:\\'],
      ['C:\\x\\', 'C:\\x'],
      ['C:\\x\\\\', 'C:\\x'],
      ['C:/x/y/', 'C:\\x\\y'],
      ['c:\\lower', 'c:\\lower'],
      ['D:\\a\\..\\b', 'D:\\b'],
      ['\\\\srv\\share\\d', '\\\\srv\\share\\d'],
      ['\\\\srv\\share\\', '\\\\srv\\share\\'],
      ['~', 'C:\\Users\\me'],
      ['~\\Recv', 'C:\\Users\\me\\Recv'],
      ['~/Recv', 'C:\\Users\\me\\Recv'],
      ['\\\\?\\C:\\long', '\\\\?\\C:\\long'],
    ];
    for (const [s, want] of t) assert.deepEqual(resolveSaveLocation(s, wdl, win), { dir: want, fellBack: false }, s);
    for (const s of ['x\\y', '\\x', 'C:', 'C:x', '%USERPROFILE%\\Dl', '/unix/path']) {
      assert.equal(resolveSaveLocation(s, wdl, win).fellBack, true, s);
    }
  });

  it('[BUG][low] a forward-slash UNC path (//server/share/dir), valid on Windows, is treated as relative and replaced by Downloads', () => {
    assert.equal(resolveSaveLocation('//srv/share/dl', wdl, win).fellBack, false);
  });
});

describe('p2a-validation platform: computer name (spec section 1)', () => {
  const mac = (exec: ExecFn, hostname = () => 'host.fallback.local') => ({ platform: 'darwin' as const, exec, hostname });

  it('macOS uses `scutil --get ComputerName` (args array, 3 s timeout), trims, strips a trailing .local, caps at 64 code points', async () => {
    const calls: Array<[string, readonly string[], number]> = [];
    const r = await getComputerName(mac(async (f, a, o) => (calls.push([f, a, o.timeoutMs]), { stdout: 'Sam\u2019s MacBook Pro.local\n' })));
    assert.equal(r, 'Sam\u2019s MacBook Pro');
    assert.deepEqual(calls, [['scutil', ['--get', 'ComputerName'], 3000]]);
    assert.equal(await getComputerName(mac(okExec('x'.repeat(100) + '\n'))), 'x'.repeat(64));
    assert.equal((await getComputerName(mac(okExec('\ud83d\ude00'.repeat(100))))).length, 128, '64 emoji (two UTF-16 units each), never half a pair');
  });

  it('macOS falls back to os.hostname() when scutil fails, times out (rejects), prints nothing, or only control/whitespace/bidi', async () => {
    for (const exec of [failExec('timed out'), okExec(''), okExec('  \n'), okExec('\u202e\u200b\u0007'), okExec('.local')]) {
      assert.equal(await getComputerName(mac(exec)), 'host.fallback');
    }
  });

  it('other platforms never spawn anything; the hostname is used', async () => {
    for (const platform of ['linux', 'win32'] as const) {
      let spawned = false;
      const r = await getComputerName({ platform, hostname: () => 'DESKTOP-ABC', exec: async () => ((spawned = true), { stdout: 'x' }) });
      assert.equal(r, 'DESKTOP-ABC');
      assert.equal(spawned, false);
    }
  });

  it('never throws and never returns empty: broken or hostile hostnames', async () => {
    const hosts: Array<() => string> = [
      () => { throw new Error('no host'); },
      () => '',
      () => '   ',
      () => '\u202e\u200b',
      () => undefined as unknown as string,
      () => null as unknown as string,
      () => 42 as unknown as string,
    ];
    for (const hostname of hosts) {
      const r = await getComputerName({ platform: 'linux', hostname });
      assert.equal(r, 'Computer');
    }
  });

  it('control and bidi characters are removed from names destined for the announce (display + wire safe)', async () => {
    const hostile = 'Evil\u202egpj.exe\u2066\u200b\u0000\u0007\u009f\u001b[31m';
    const r = await getComputerName({ platform: 'linux', hostname: () => hostile });
    assert.ok(!/[\u202a-\u202e\u2066-\u2069\u200b-\u200f\ufeff\u0000-\u001f\u007f-\u009f]/.test(r), JSON.stringify(r));
    const m = await getComputerName(mac(okExec(hostile + '\n')));
    assert.equal(m, r);
  });

  it('.local stripping: case-insensitive, exactly one suffix, not for look-alikes', () => {
    const t: Array<[string, string]> = [
      ['Mac.local', 'Mac'],
      ['Mac.LOCAL', 'Mac'],
      ['Mac.Local  \n', 'Mac'],
      ['a.local.local', 'a.local'],
      ['Mac.localhost', 'Mac.localhost'],
      ['localmac', 'localmac'],
      ['my.local.lan', 'my.local.lan'],
      ['.local', ''],
      ['x'.repeat(70) + '.local', 'x'.repeat(64)],
      ['x'.repeat(58) + '.local', 'x'.repeat(58)],
    ];
    for (const [raw, want] of t) assert.equal(cleanComputerName(raw), want, JSON.stringify(raw));
  });

  it('[BUG][low] ".local" followed by an invisible/control character is still stripped (sanitize first, then strip)', () => {
    for (const raw of ['Mac.local\u200b', 'Mac.local\u0000', 'Mac.local\u202e', 'Mac.local\u0007\n']) {
      assert.equal(cleanComputerName(raw), 'Mac', JSON.stringify(raw));
    }
  });

  it('getOwnIPv4s applies the same eligibility filter as discovery', () => {
    const nic = (address: string, extra = {}) => ({ address, netmask: '255.255.255.0', family: 'IPv4', internal: false, ...extra });
    const ips = getOwnIPv4s({
      networkInterfaces: () => ({
        lo0: [nic('127.0.0.1', { internal: true })],
        en0: [nic('192.168.1.5'), nic('169.254.3.3'), { address: 'fe80::1', netmask: 'ffff::', family: 'IPv6', internal: false }],
        utun3: [nic('10.9.9.9')],
        docker0: [nic('172.17.0.1')],
        'Wi-Fi': [nic('10.0.0.7')],
      }),
    });
    assert.deepEqual(ips, ['192.168.1.5', '10.0.0.7']);
  });

  it('editorLabel / osLabel never yield empty or unsafe labels', () => {
    assert.equal(editorLabel('Visual Studio Code'), 'VS Code');
    assert.equal(editorLabel('cursor'), 'Cursor');
    assert.equal(editorLabel('Visual Studio Code - Insiders'), 'Visual Studio Code - Insiders');
    assert.equal(editorLabel(''), 'Editor');
    assert.equal(editorLabel('\u202e\u200b'), 'Editor');
    assert.equal(editorLabel('x'.repeat(100)).length, 32);
    assert.equal(osLabel('darwin'), 'macOS');
    assert.equal(osLabel('win32'), 'Windows');
    assert.equal(osLabel('linux'), 'Linux');
    assert.ok(osLabel('freebsd' as NodeJS.Platform).length > 0 && osLabel('freebsd' as NodeJS.Platform).length <= 16);
    assert.equal(osLabel('\u202e\u200b' as NodeJS.Platform), 'Other');
  });
});

describe('p2a-validation platform: marking received files (spec section 7 Marking)', () => {
  const NASTY = [
    '/tmp/plain',
    '/tmp/it\'s a "dir"; rm -rf ~; $(id) `id` | cat & echo',
    '/tmp/new\nline',
    '/tmp/-rf',
    '-r',
    '/tmp/\u202egpj.exe',
    '/tmp/%USERPROFILE%/$HOME/*',
  ];

  it('quarantine runs `xattr -w -r com.apple.quarantine <value> <dir>` with an ARGS ARRAY; the dir is one untouched element, whatever it contains', async () => {
    for (const dir of NASTY) {
      const calls: Array<{ file: string; args: readonly string[]; t: number }> = [];
      const ok = await markQuarantine(dir, {
        platform: 'darwin',
        now: () => 1_700_000_000_123,
        exec: async (file, args, o) => (calls.push({ file, args, t: o.timeoutMs }), { stdout: '' }),
      });
      if (!dir.startsWith('/')) {
        // fix round: a non-absolute dir ("-r" would be parsed by xattr as an option) is refused without spawning
        assert.equal(ok, false);
        assert.equal(calls.length, 0);
        continue;
      }
      assert.equal(ok, true);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.file, 'xattr');
      assert.deepEqual(calls[0]!.args, ['-w', '-r', 'com.apple.quarantine', '0083;6553f100;OpenFile;', dir]);
      assert.equal(calls[0]!.t, 30_000);
    }
  });

  it('quarantine value format: 0083;<lowercase hex unix seconds>;OpenFile;', () => {
    for (const t of [0, 999, 1_700_000_000_999, 4_102_444_800_000]) {
      const v = quarantineValue(t);
      assert.match(v, /^0083;[0-9a-f]+;OpenFile;$/);
      assert.equal(parseInt(v.split(';')[1]!, 16), Math.floor(t / 1000));
    }
  });

  it('quarantine is skipped off macOS (no exec) and failures are swallowed', async () => {
    for (const platform of ['linux', 'win32'] as const) {
      let ran = false;
      assert.equal(await markQuarantine('/x', { platform, exec: async () => ((ran = true), { stdout: '' }) }), false);
      assert.equal(ran, false);
    }
    const logs: string[] = [];
    assert.equal(await markQuarantine('/x', { platform: 'darwin', exec: failExec('xattr: No such file'), log: (m) => logs.push(m) }), false);
    assert.equal(logs.length, 1);
  });

  it('[HAZARD->FIXED] markQuarantine requires an absolute directory: a relative dir such as "-r" (an xattr option) is refused without spawning', async () => {
    let spawned = 0;
    const logs: string[] = [];
    const exec: ExecFn = async () => (spawned++, { stdout: '' });
    for (const dir of ['-r', 'relative/dir', '', '.', '../x', '-w']) {
      assert.equal(await markQuarantine(dir, { platform: 'darwin', exec, log: (m) => void logs.push(m) }), false, JSON.stringify(dir));
    }
    assert.equal(await markQuarantine('/abs\0/x', { platform: 'darwin', exec }), false);
    assert.equal(spawned, 0);
    assert.equal(logs.length, 6);
    assert.equal(await markQuarantine('/Users/me/Downloads/.openfile-x', { platform: 'darwin', exec }), true);
    assert.equal(spawned, 1);
  });

  it('REAL macOS check: one xattr spawn quarantines the dir, nested files and sub-dirs of a hostile-named tree', async function () {
    if (process.platform !== 'darwin') return this.skip();
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'of-q-'));
    try {
      const mark = 'OF_INJECT_MARK_' + process.pid;
      const dir = path.join(root, `it's "q"; touch ${mark}; $(touch ${mark}2) \`touch ${mark}3\``);
      await fsp.mkdir(path.join(dir, 'sub dir'), { recursive: true });
      await fsp.writeFile(path.join(dir, 'a.txt'), 'a');
      await fsp.writeFile(path.join(dir, 'sub dir', 'b;c.txt'), 'b');
      assert.equal(await markQuarantine(dir, { now: () => 1_700_000_000_000 }), true);
      for (const f of [dir, path.join(dir, 'a.txt'), path.join(dir, 'sub dir'), path.join(dir, 'sub dir', 'b;c.txt')]) {
        const v = execFileSync('xattr', ['-p', 'com.apple.quarantine', f]).toString().trim();
        assert.equal(v, '0083;6553f100;OpenFile;', f);
      }
      assert.deepEqual((await fsp.readdir(root)).sort(), [path.basename(dir)], 'no injected command ran');
      for (const m of [mark, mark + '2', mark + '3']) {
        const leaked = await fsp.stat(path.join(process.cwd(), m)).then(() => true, () => false);
        if (leaked) await fsp.rm(path.join(process.cwd(), m), { force: true });
        assert.equal(leaked, false, 'shell injection created ' + m);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('defaultExec never uses a shell: metacharacters in arguments arrive verbatim', async () => {
    const arg = 'a;b && c | d `e` $(f) "g" \'h\' *';
    const r = await defaultExec(process.execPath, ['-p', 'process.argv[1]', '--', arg], { timeoutMs: 10_000 });
    assert.equal(r.stdout.trim(), arg);
  });

  it('[BUG][low] defaultExec must settle at its timeout even if the child ignores SIGTERM (use SIGKILL / settle independently of exit)', async function () {
    this.timeout(15000);
    // child exits by itself after 4 s so nothing leaks from the test
    const child = "process.on('SIGTERM',()=>{});setTimeout(()=>process.exit(0),4000);setInterval(()=>{},100)";
    let settled = false;
    const p = defaultExec(process.execPath, ['-e', child], { timeoutMs: 200 }).then(
      () => { settled = true; },
      () => { settled = true; },
    );
    await new Promise((r) => setTimeout(r, 1800));
    const settledAtTimeout = settled;
    await p; // let the child finish
    assert.equal(settledAtTimeout, true, 'reg/xattr/scutil callers would hang for as long as the child lives');
  });

  const ZONE = '[ZoneTransfer]\r\nZoneId=3\r\n';

  it('MOTW: exact Zone.Identifier content and stream path per file; counts marked/failed; nothing off Windows', async () => {
    assert.equal(ZONE_IDENTIFIER_CONTENT, ZONE);
    const written = new Map<string, string>();
    const fs = {
      writeFile: async (p: string, d: string) => {
        if (p.includes('bad')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        written.set(p, String(d));
      },
    } as unknown as PlatformFs;
    const files = ['C:\\tmp\\a.txt', 'C:\\tmp\\sub\\b c.txt', 'C:\\tmp\\bad.txt', 'C:\\tmp\\\u00fcn\u00ef.bin'];
    const r = await markMotw(files, { platform: 'win32', fs });
    assert.deepEqual(r, { marked: 3, failed: 1 });
    assert.deepEqual([...written.keys()].sort(), ['C:\\tmp\\a.txt:Zone.Identifier', 'C:\\tmp\\sub\\b c.txt:Zone.Identifier', 'C:\\tmp\\\u00fcn\u00ef.bin:Zone.Identifier'].sort());
    for (const v of written.values()) assert.equal(v, ZONE);
    for (const platform of ['darwin', 'linux'] as const) {
      let n = 0;
      const none = { writeFile: async () => void n++ } as unknown as PlatformFs;
      assert.deepEqual(await markMotw(files, { platform, fs: none }), { marked: 0, failed: 0 });
      assert.equal(n, 0);
    }
    assert.deepEqual(await markMotw([], { platform: 'win32', fs }), { marked: 0, failed: 0 });
  });

  it('MOTW: never more than 8 writes in flight, every file is attempted exactly once even when many fail', async () => {
    let inflight = 0;
    let max = 0;
    const seen: string[] = [];
    const fs = {
      writeFile: async (p: string) => {
        inflight++;
        max = Math.max(max, inflight);
        seen.push(p);
        await new Promise((r) => setImmediate(r));
        inflight--;
        if (seen.length % 3 === 0) throw new Error('fail');
      },
    } as unknown as PlatformFs;
    const files = Array.from({ length: 100 }, (_, i) => `C:\\t\\f${i}`);
    const r = await markMotw(files, { platform: 'win32', fs });
    assert.equal(r.marked + r.failed, 100);
    assert.equal(new Set(seen).size, 100);
    assert.ok(max <= 8 && max >= 2, `max in flight ${max}`);
  });
});

describe('p2a-validation platform: free space and import side effects', () => {
  it('freeSpaceBytes = bavail * bsize (bigint safe); statfs failures and nonsense are "unknown"', async () => {
    const mk = (v: unknown, fail = false): PlatformFs => ({ statfs: async () => { if (fail) throw new Error('ENOENT'); return v; } }) as unknown as PlatformFs;
    assert.equal(await freeSpaceBytes('/d', { fs: mk({ bavail: 1000n, bsize: 4096n }) }), 4_096_000);
    assert.equal(await freeSpaceBytes('/d', { fs: mk({ bavail: 0, bsize: 4096 }) }), 0);
    assert.equal(await freeSpaceBytes('/d', { fs: mk({ bavail: 10, bsize: 1 }, true) }), undefined);
    assert.equal(await freeSpaceBytes('/d', { fs: mk({ bavail: -5, bsize: 4096 }) }), undefined);
    assert.equal(await freeSpaceBytes('/d', { fs: mk({ bavail: NaN, bsize: 4096 }) }), undefined);
    assert.equal(await freeSpaceBytes('/d', { fs: mk({ bavail: Infinity, bsize: 4096 }) }), undefined);
    assert.equal(await freeSpaceBytes('/d', { fs: mk({}) }), undefined);
    assert.equal(await freeSpaceBytes('/d', { fs: mk(undefined) }), undefined);
  });

  it('[HAZARD->FIXED] freeSpaceBytes on a not-yet-created saveLocation asks about the nearest existing ancestor (same volume) instead of reporting "unknown"', async () => {
    const calls: string[] = [];
    const enoent = (): Error => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    const fs = {
      statfs: async (p: string) => {
        calls.push(p);
        if (p === '/Volumes/Small/not-yet' || p === '/Volumes/Small/not-yet/deeper') throw enoent();
        return { bavail: 10, bsize: 4096 };
      },
    } as unknown as PlatformFs;
    assert.equal(await freeSpaceBytes('/Volumes/Small/not-yet/deeper', { fs, platform: 'darwin' }), 40960);
    assert.deepEqual(calls, ['/Volumes/Small/not-yet/deeper', '/Volumes/Small/not-yet', '/Volumes/Small']);
    // nothing exists up to the root: unknown; a non-ENOENT error is not walked past
    const none = { statfs: async () => { throw enoent(); } } as unknown as PlatformFs;
    assert.equal(await freeSpaceBytes('/a/b/c', { fs: none, platform: 'darwin' }), undefined);
    const calls2: string[] = [];
    const eacces = { statfs: async (p: string) => { calls2.push(p); throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } } as unknown as PlatformFs;
    assert.equal(await freeSpaceBytes('/a/b', { fs: eacces, platform: 'darwin' }), undefined);
    assert.deepEqual(calls2, ['/a/b']);
  });

  it('importing platform.ts and discovery.ts spawns nothing, opens no socket and arms no timer', () => {
    const script = `
      const cp = require('node:child_process');
      const dgram = require('node:dgram');
      const calls = [];
      for (const k of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']) { const o = cp[k]; cp[k] = function(){ calls.push('child_process.'+k); return o.apply(this, arguments); }; }
      const oc = dgram.createSocket; dgram.createSocket = function(){ calls.push('dgram.createSocket'); return oc.apply(this, arguments); };
      const st = global.setTimeout, si = global.setInterval, sm = global.setImmediate;
      global.setTimeout = function(){ calls.push('setTimeout'); return st.apply(this, arguments); };
      global.setInterval = function(){ calls.push('setInterval'); return si.apply(this, arguments); };
      global.setImmediate = function(){ calls.push('setImmediate'); return sm.apply(this, arguments); };
      const base = ${JSON.stringify(path.resolve(__dirname, '../../../src/core'))};
      for (const m of ['platform','discovery','identity','keystore','store','limits']) require(base + '/' + m);
      console.log(JSON.stringify(calls));
    `;
    const out = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' }).trim();
    assert.equal(out, '[]');
  });
});
