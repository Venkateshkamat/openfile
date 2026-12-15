// Phase 4 validation: test mode gating (spec section 8 "Test hook", brief: OPENFILE_DISCOVERY_PORT is ignored
// outside test mode) and the source-level guarantees that the hooks are only registered in test mode.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'mocha';
import { DEFAULT_LIMITS } from '../../../src/core/limits';
import { discoveryLimits, isTestMode } from '../../../src/host/testmode';

const ROOT = path.resolve(__dirname, '../../../..');
const read = (p: string): string => fs.readFileSync(path.join(ROOT, p), 'utf8');

describe('p4 validation: test mode gating', () => {
  it('isTestMode is true only for the exact string "1"', () => {
    for (const v of [undefined, '', '0', 'true', 'TRUE', 'yes', ' 1', '1 ', '01', '11', 'on']) assert.equal(isTestMode({ OPENFILE_TEST: v }), false, JSON.stringify(v));
    assert.equal(isTestMode({ OPENFILE_TEST: '1' }), true);
  });

  it('OPENFILE_DISCOVERY_PORT is ignored unless test mode is on', () => {
    for (const t of [undefined, '0', 'true', ' 1', '']) {
      assert.equal(discoveryLimits({ OPENFILE_TEST: t, OPENFILE_DISCOVERY_PORT: '45999' }).discovery.port, DEFAULT_LIMITS.discovery.port, `OPENFILE_TEST=${JSON.stringify(t)}`);
    }
    assert.equal(DEFAULT_LIMITS.discovery.port, 41917);
  });

  it('in test mode only a plain 1..5 digit port <= 65535 is honoured; junk falls back to the default', () => {
    const lim = (p: string | undefined) => discoveryLimits({ OPENFILE_TEST: '1', OPENFILE_DISCOVERY_PORT: p }).discovery.port;
    assert.equal(lim('45999'), 45999);
    assert.equal(lim('0'), 0);
    for (const bad of [undefined, '', '65536', '99999', '-1', '1e3', '0x10', ' 80', '80 ', '1.5', '123456', 'abc', '４５９９９']) assert.equal(lim(bad), DEFAULT_LIMITS.discovery.port, JSON.stringify(bad));
  });

  it('discoveryLimits never mutates DEFAULT_LIMITS (the real port cannot be moved by a test run in the same process)', () => {
    discoveryLimits({ OPENFILE_TEST: '1', OPENFILE_DISCOVERY_PORT: '45999' });
    assert.equal(DEFAULT_LIMITS.discovery.port, 41917);
    assert.ok(Object.isFrozen(DEFAULT_LIMITS) || DEFAULT_LIMITS.discovery.port === 41917);
  });

  it('registerTestHooks is the only registration of openfile.test.* commands and sits behind `if (this.testMode)`', () => {
    const host = read('src/host/host.ts');
    assert.match(host, /if \(this\.testMode\) this\.disposables\.push\(\.\.\.registerTestHooks\(this\)\)/);
    const offenders: string[] = [];
    for (const f of fs.readdirSync(path.join(ROOT, 'src/host'))) {
      const src = read(`src/host/${f}`);
      if (f !== 'testhooks.ts' && /openfile\.test\./.test(src.replace(/\/\/.*$/gm, ''))) offenders.push(f);
    }
    assert.deepEqual(offenders, []);
    const pkg = JSON.parse(read('package.json')) as { contributes: { commands: Array<{ command: string }> } };
    assert.ok(!pkg.contributes.commands.some((c) => c.command.includes('.test.')));
  });

  it('the host honours test-only webview messages only in test mode (test-result is ignored otherwise)', () => {
    const panel = read('src/host/panel.ts');
    assert.match(panel, /case 'test-result': \{\s*if \(!this\.host\.testMode\) return;/);
  });

  it('[observation] the shipped webview bundle contains the test hook code paths (harmless: only the host can post to the webview)', () => {
    const js = fs.existsSync(path.join(ROOT, 'dist/media/panel.js')) ? fs.readFileSync(path.join(ROOT, 'dist/media/panel.js'), 'utf8') : '';
    if (js) assert.ok(/test-drop|test-snapshot/.test(js), 'dev bundle includes the hook (informational)');
  });
});
