// Source-scan and manifest tests for Phase 4: the efficiency rules (spec §2), webview security (spec §8) and the
// contributions (spec §1, §8) stay true as the code changes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'mocha';

const ROOT = path.resolve(__dirname, '../../../..');
// Line endings are normalised so the line-based scans below see the same text on a CRLF checkout (Windows, core.autocrlf).
const read = (p: string): string => fs.readFileSync(path.join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');
const pkg = JSON.parse(read('package.json')) as Record<string, any>;

function files(dir: string, ext = '.ts'): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) {
      const rel = path.join(d, e.name);
      if (e.isDirectory()) walk(rel);
      else if (e.name.endsWith(ext)) out.push(rel);
    }
  };
  walk(dir);
  return out;
}

/** Source without comments and string/template contents that are mere prose is hard; strip comments only. */
const code = (p: string): string =>
  read(p)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((l) => l.replace(/(^|[^:'"`])\/\/.*$/, '$1'))
    .join('\n');

const TIMER = /\b(setTimeout|setInterval|setImmediate|requestAnimationFrame|requestIdleCallback)\s*\(/;

describe('p4 hygiene: no global timers (spec §2.1)', () => {
  it('src/host and src/extension.ts create timers only through the injected Scheduler', () => {
    const bad = [...files('src/host'), 'src/extension.ts'].filter((f) => TIMER.test(code(f)));
    assert.deepEqual(bad, []);
  });

  it('src/webview: timers.ts is the only file that creates a timer; nothing uses setInterval or animation frames', () => {
    const bad: string[] = [];
    for (const f of files('src/webview')) {
      const c = code(f);
      if (/\b(setInterval|setImmediate|requestAnimationFrame|requestIdleCallback)\s*\(/.test(c)) bad.push(`${f}: interval/raf`);
      if (!f.endsWith('timers.ts') && /\b(setTimeout|clearTimeout)\s*\(/.test(c)) bad.push(`${f}: setTimeout`);
    }
    assert.deepEqual(bad, []);
  });

  it('the webview stylesheet has no infinite animation except the discovery spinner, and no external resources', () => {
    const css = read('src/webview/panel.css').replace(/\/\*[\s\S]*?\*\//g, '');
    const infinite = [...css.matchAll(/[^{}]*\{[^{}]*animation[^{}]*infinite[^{}]*\}/g)].map((m) => m[0].trim().split('{')[0]!.trim());
    assert.deepEqual(infinite, ['.spin']);
    assert.ok(!/@import|url\(\s*['"]?(https?:|\/\/)|@font-face/.test(css));
    assert.match(css, /prefers-reduced-motion/);
    assert.match(css, /\.paused/);
    // The schematic look is opaque: no blur, no translucent colours, no opacity.
    assert.ok(!/backdrop-filter|filter\s*:|rgba\(|hsla\(|\bopacity\s*:|box-shadow|text-shadow/.test(css), 'opaque surfaces only');
    // Gradients: the static dot grid and the dotted progress bar, nothing else.
    const gradients = [...css.matchAll(/([^{}]*)\{[^{}]*(?:linear|radial|conic)-gradient[^{}]*\}/g)].map((m) => m[1]!.trim());
    assert.deepEqual(gradients.sort(), ['.bar i', '.pane::before']);
    assert.ok(!/@keyframes (?!rot\b)/.test(css), 'only the spinner has keyframes');
    assert.ok(!/transition\s*:/.test(css.replace(/@media \(prefers-reduced-motion[\s\S]*?\n\}/, '')), 'no transitions');
  });
});

describe('p4 hygiene: webview security (spec §8)', () => {
  it('no inline style attributes anywhere in webview markup, and no setAttribute("style")', () => {
    for (const f of files('src/webview')) {
      const c = code(f);
      assert.ok(!/\sstyle=["'\\]/.test(c), `${f} has an inline style attribute`);
      assert.ok(!/setAttribute\(\s*['"]style['"]/.test(c), `${f} sets a style attribute`);
      assert.ok(!/\binsertAdjacentHTML|document\.write|eval\(|new Function\(/.test(c), `${f} uses a dangerous API`);
    }
  });

  it('the webview imports no vscode, no Node built-ins and no network APIs', () => {
    for (const f of files('src/webview')) {
      const c = code(f);
      assert.ok(!/from ['"](vscode|node:[^'"]+|fs|path|os|net|child_process)['"]/.test(c), `${f} imports a host module`);
      assert.ok(!/\b(fetch|XMLHttpRequest|WebSocket|EventSource|importScripts)\s*\(/.test(c), `${f} uses the network`);
      assert.ok(!/https?:\/\//.test(c.replace(/'[^']*w3\.org[^']*'|"[^"]*w3\.org[^"]*"/g, '')), `${f} mentions a URL`);
    }
  });

  it('the panel provider keeps the view retained, scripts on, and resources limited to dist/media', () => {
    const c = code('src/host/panel.ts');
    assert.match(read('src/host/host.ts'), /retainContextWhenHidden:\s*true/);
    assert.match(c, /enableScripts:\s*true/);
    assert.match(c, /localResourceRoots:\s*\[\s*mediaRoot\s*\]/);
    assert.match(c, /joinPath\(this\.extensionUri,\s*'dist',\s*'media'\)/);
    assert.match(c, /parseWebviewMessage\(raw\)/, 'every inbound message is validated');
    assert.match(c, /randomBytes\(24\)/, 'a fresh nonce per load');
  });

  it('the vscode-free host modules really do not import vscode', () => {
    for (const f of ['protocol', 'pull', 'forwarder', 'notify-logic', 'status-logic', 'command-logic', 'staging', 'actions', 'html', 'format', 'testmode']) {
      assert.ok(!/from ['"]vscode['"]/.test(code(`src/host/${f}.ts`)), `${f}.ts imports vscode`);
    }
    for (const f of [...files('src/core'), ...files('src/hub')]) assert.ok(!/from ['"]vscode['"]/.test(code(f)), `${f} imports vscode`);
  });

  it('test hooks are registered only in test mode and are not contributed by package.json', () => {
    assert.match(code('src/host/host.ts'), /if \(this\.testMode\) this\.disposables\.push\(\.\.\.registerTestHooks\(this\)\)/);
    assert.ok(!/openfile\.test\./.test(JSON.stringify(pkg.contributes)));
    const hooks = code('src/host/testhooks.ts');
    for (const m of hooks.matchAll(/reg\('(openfile\.test\.[A-Za-z]+)'/g)) assert.ok(read('src/host/testhooks.ts').includes(`'${m[1]}',`), m[1]);
    // the discovery port override lives in testmode.ts and is gated by isTestMode
    assert.match(code('src/host/testmode.ts'), /if \(!isTestMode\(env\)\) return DEFAULT_LIMITS/);
    assert.ok(!/OPENFILE_DISCOVERY_PORT/.test(code('src/host/host.ts')), 'only testmode.ts reads the override');
  });

  it('activation is synchronous and starts nothing slow', () => {
    const c = code('src/extension.ts');
    assert.match(c, /export function activate\(context: vscode\.ExtensionContext\): void/);
    assert.ok(!/\bawait\b/.test(c.split('export async function deactivate')[0]!));
    const host = code('src/host/host.ts');
    assert.match(host, /this\.booted = this\.boot\(\)\.catch/, 'boot runs in the background');
    assert.ok(!/\bawait\b/.test(host.slice(host.indexOf('activate(): void'), host.indexOf('whenBooted(): Promise<void>'))), 'activate() awaits nothing');
  });
});

describe('p4 hygiene: contributions (spec §1, §8)', () => {
  const c = pkg.contributes as Record<string, any>;

  it('activity bar container and the webview view', () => {
    assert.deepEqual(c.viewsContainers.activitybar, [{ id: 'openfile', title: 'OpenFile', icon: 'media/activity.svg' }]);
    assert.deepEqual(c.views.openfile, [{ id: 'openfile.panel', name: 'OpenFile', type: 'webview' }]);
    assert.ok(fs.existsSync(path.join(ROOT, 'media/activity.svg')));
  });

  it('commands: the six, all in the OpenFile category', () => {
    const cmds = c.commands as Array<{ command: string; title: string; category: string }>;
    assert.deepEqual(
      cmds.map((x) => [x.command, x.title]),
      [
        ['openfile.open', 'Open'],
        ['openfile.sendFiles', 'Send Files…'],
        ['openfile.changeName', 'Change Name'],
        ['openfile.toggleDiscoverable', 'Toggle Discoverable'],
        ['openfile.connectByIp', 'Connect by IP…'],
        ['openfile.sendFromExplorer', 'Send with OpenFile…'],
      ],
    );
    assert.ok(cmds.every((x) => x.category === 'OpenFile'));
  });

  it('every contributed command has a handler registered in commands.ts', () => {
    const src = code('src/host/commands.ts');
    for (const x of c.commands as Array<{ command: string }>) {
      const key = x.command.replace('openfile.', '');
      assert.ok(src.includes(`'${x.command}'`) || new RegExp(`${key}:\\s*'${x.command}'`).test(src), x.command);
    }
  });

  it('Explorer menu: file: only, not in remote or virtual windows; hidden from the palette', () => {
    const ex = c.menus['explorer/context'] as Array<{ command: string; when: string }>;
    assert.equal(ex.length, 1);
    assert.equal(ex[0]!.command, 'openfile.sendFromExplorer');
    assert.match(ex[0]!.when, /resourceScheme == file/);
    assert.match(ex[0]!.when, /!remoteName/);
    assert.match(ex[0]!.when, /!virtualWorkspace/);
    assert.deepEqual(c.menus.commandPalette, [{ command: 'openfile.sendFromExplorer', when: 'false' }]);
  });

  it('settings: discoverable and saveLocation', () => {
    const p = c.configuration.properties as Record<string, any>;
    assert.deepEqual(Object.keys(p).sort(), ['openfile.discoverable', 'openfile.saveLocation']);
    assert.equal(p['openfile.discoverable'].type, 'boolean');
    assert.equal(p['openfile.discoverable'].default, true);
    assert.equal(p['openfile.discoverable'].scope, 'application');
    assert.equal(p['openfile.saveLocation'].type, 'string');
    assert.equal(p['openfile.saveLocation'].default, '');
    assert.equal(p['openfile.saveLocation'].scope, 'application');
    assert.equal(p['openfile.saveLocation'].ignoreSync, true);
    for (const k of Object.keys(p)) assert.ok(p[k].markdownDescription.length > 40, `${k} has a clear description`);
  });

  it('activation stays onStartupFinished; the files allow-list ships the webview assets', () => {
    assert.deepEqual(pkg.activationEvents, ['onStartupFinished']);
    for (const f of ['dist/media/panel.js', 'dist/media/panel.css']) assert.ok((pkg.files as string[]).includes(f), f);
    assert.ok(!(pkg.files as string[]).some((f) => /\*|^!/.test(f) && f.startsWith('dist/media')), 'explicit assets: a glob would ship source maps after a dev build');
    assert.ok((pkg.files as string[]).includes('dist/extension.js'));
    assert.equal(pkg.dependencies, undefined);
  });

  it('the build copies the stylesheet next to the script', () => {
    assert.match(read('esbuild.js'), /panel\.css/);
    assert.match(read('esbuild.js'), /entryPoints:\s*\['src\/webview\/panel\.ts'\]/);
  });
});
