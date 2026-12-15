import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { buildCsp, buildHtml, nonceFromBytes } from '../../../src/host/html';
import { discoveryLimits, isTestMode } from '../../../src/host/testmode';
import { DEFAULT_LIMITS } from '../../../src/core/limits';

describe('p4 webview document', () => {
  const opts = { cspSource: 'https://file+.vscode-resource.vscode-cdn.net', nonce: 'AbC123', scriptUri: 'https://x/panel.js', styleUri: 'https://x/panel.css' };

  it('the CSP is exactly the spec one, with the nonce', () => {
    assert.equal(
      buildCsp('SRC', 'N0nce'),
      "default-src 'none'; style-src SRC; script-src 'nonce-N0nce'; img-src SRC data:; font-src SRC",
    );
  });

  it('the document carries the CSP, one nonce-ed external script, one stylesheet, and nothing inline', () => {
    const h = buildHtml(opts);
    assert.ok(h.includes(`content="${buildCsp(opts.cspSource, opts.nonce)}"`));
    assert.equal((h.match(/<script\b/g) ?? []).length, 1);
    assert.match(h, /<script nonce="AbC123" src="https:\/\/x\/panel\.js"><\/script>/);
    assert.match(h, /<link rel="stylesheet" href="https:\/\/x\/panel\.css">/);
    assert.ok(!/\sstyle=/.test(h), 'no inline style attributes');
    assert.ok(!/<style\b/.test(h), 'no style element');
    assert.ok(!/\son\w+=/.test(h), 'no inline handlers');
    assert.ok(!/unsafe-inline|unsafe-eval|http:|\*/.test(buildCsp(opts.cspSource, opts.nonce)), 'no loosened directive');
  });

  it('values are attribute-escaped', () => {
    const h = buildHtml({ ...opts, nonce: 'a"b', scriptUri: 'x"><script>alert(1)</script>' });
    assert.ok(!h.includes('<script>alert'), 'no injected script');
    assert.equal((h.match(/<script\b/g) ?? []).length, 1);
  });

  it('nonces come from the supplied bytes, alphanumeric only, one character per byte', () => {
    const n = nonceFromBytes(Uint8Array.from({ length: 24 }, (_, i) => i * 11));
    assert.equal(n.length, 24);
    assert.match(n, /^[A-Za-z0-9]+$/);
    assert.notEqual(nonceFromBytes(new Uint8Array(24).fill(1)), nonceFromBytes(new Uint8Array(24).fill(2)));
  });
});

describe('p4 test mode and the discovery-port override', () => {
  it('test mode is exactly OPENFILE_TEST=1', () => {
    assert.equal(isTestMode({ OPENFILE_TEST: '1' }), true);
    for (const v of [undefined, '', '0', 'true', 'yes', '11', ' 1']) assert.equal(isTestMode({ OPENFILE_TEST: v }), false, String(v));
  });

  it('OPENFILE_DISCOVERY_PORT is honoured ONLY in test mode', () => {
    assert.equal(discoveryLimits({ OPENFILE_DISCOVERY_PORT: '45000' }).discovery.port, DEFAULT_LIMITS.discovery.port);
    assert.equal(discoveryLimits({ OPENFILE_TEST: '0', OPENFILE_DISCOVERY_PORT: '45000' }).discovery.port, 41917);
    assert.equal(discoveryLimits({ OPENFILE_TEST: '1', OPENFILE_DISCOVERY_PORT: '45000' }).discovery.port, 45000);
  });

  it('a bad override falls back to the real port, never to something odd', () => {
    for (const v of ['', 'abc', '-1', '65536', '1e3', '41917x', '99999999', ' 45000']) {
      assert.equal(discoveryLimits({ OPENFILE_TEST: '1', OPENFILE_DISCOVERY_PORT: v }).discovery.port, 41917, v);
    }
    assert.equal(discoveryLimits({ OPENFILE_TEST: '1' }).discovery.port, 41917);
  });

  it('the override changes nothing else about the limits', () => {
    const l = discoveryLimits({ OPENFILE_TEST: '1', OPENFILE_DISCOVERY_PORT: '45000' });
    assert.deepEqual({ ...l, discovery: { ...l.discovery, port: 41917 } }, { ...DEFAULT_LIMITS, discovery: { ...DEFAULT_LIMITS.discovery } });
  });
});
