// Phase 4 validation: a webview reload (Developer: Reload Webviews) starts a new document whose dropped-selection ids
// restart at 1, while the host still remembers the ids of earlier, finished selections as "closed".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'mocha';
import { FakeScheduler } from '../../../src/core/scheduler';
import { PullServicer } from '../../../src/host/pull';

const ROOT = path.resolve(__dirname, '../../../..');

describe('p4 validation: webview reload vs. remembered closed source ids', () => {
  it('PullServicer refuses a reused srcId until closeAll() clears the closed set (so the host must call it when a NEW document says ready)', async () => {
    const posted: unknown[] = [];
    const pull = new PullServicer({ scheduler: new FakeScheduler(), post: (m) => (posted.push(m), true) });
    pull.pullFn(1)(1, 0, 0, 10); // first selection of the first document
    pull.closeSource(1); // its transfer ended
    await assert.rejects(() => pull.pullFn(1)(1, 0, 0, 10), /no longer available/);
    pull.closeAll();
    const p = pull.pullFn(1)(1, 0, 0, 10);
    p.catch(() => undefined);
    assert.ok(posted.some((m) => (m as { type: string }).type === 'pull'), 'after closeAll the id is usable again');
  });

  it('[BUG][medium] PanelProvider resets the host-side source bookkeeping when a new document sends `ready` (a reload keeps the same WebviewView, so teardownView never runs)', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/host/panel.ts'), 'utf8');
    const ready = /case 'ready':([\s\S]*?)case 'pull-result':/.exec(src);
    assert.ok(ready, "found the 'ready' case");
    assert.match(ready[1]!, /actions\.reset\(\)|pull\.closeAll\(/, "after a webview reload the first dropped send fails with \"<file> changed or was deleted\": 'ready' must call host.actions.reset() (or pull.closeAll())");
  });
});
