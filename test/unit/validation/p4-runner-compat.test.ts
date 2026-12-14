// Phase 4 validation: the in-editor integration runner must be loadable on the minimum supported VS Code (1.90.0:
// Electron 29, Node 20.9). `engines.vscode: ^1.90.0` is only meaningful if the suite can run there.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'mocha';

const ROOT = path.resolve(__dirname, '../../../..');

describe('p4 validation: integration runner compatibility', () => {
  it('[BUG][medium] test/integration/suite/index.ts require()s mocha; the installed mocha must therefore be loadable with require() on Node 20.9 (VS Code 1.90.0)', () => {
    const idx = fs.readFileSync(path.join(ROOT, 'test/integration/suite/index.ts'), 'utf8');
    assert.match(idx, /from 'mocha'/, 'the runner imports mocha (compiled to require)');
    const mocha = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules/mocha/package.json'), 'utf8')) as { version: string; type?: string; exports?: unknown; engines?: { node?: string } };
    // VS Code 1.90.0 ships Node 20.9.x, which cannot require() an ES module (that needs Node >= 20.19 / 22.12).
    const esmOnly = mocha.type === 'module' && (mocha.exports === undefined || !JSON.stringify(mocha.exports).includes('"require"'));
    assert.equal(esmOnly, false, `mocha ${mocha.version} is ESM-only (engines.node ${mocha.engines?.node}): "npm run test:integration" fails on VS Code 1.90.0 with ERR_REQUIRE_ESM. Pin mocha ^10/^11 for the integration run, or load it with a real dynamic import().`);
  });
});
