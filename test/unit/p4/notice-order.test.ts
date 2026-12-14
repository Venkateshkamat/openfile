// A notice that refers to snapshot content must never reach a client window before that content: the host looks the prompt
// up in the window's own snapshot the moment the `incoming` notice arrives (native toast).
import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, describe, it } from 'mocha';
import type { EngineEvent, Notice, PromptView } from '../../../src/core/engine';
import { Cluster, waitFor } from '../p2c/cluster';
import { cleanup, makePeer, makeTmp, makeTree } from '../p2c/helpers';

let cluster: Cluster | undefined;
afterEach(async () => {
  await cluster?.dispose();
  cluster = undefined;
  await cleanup();
});

describe('p4 RPC: a notice is never ahead of the state it refers to', function () {
  this.timeout(60_000);

  it('the client window already holds the prompt when its `incoming` notice arrives', async () => {
    cluster = new Cluster();
    const a = await cluster.open('lead');
    const b = await cluster.open('cl1');
    await Promise.all([cluster.ready(a), cluster.ready(b)]);
    await b.ctl.setName('Cluster');
    await waitFor(() => b.ctl.getSnapshot().online, 8000, 'online');
    const dana = await makePeer('Dana', { policy: { confirm: 'yes' } });
    const ls = a.ctl.getSnapshot();
    assert.ok((await b.ctl.connectByIp(`127.0.0.1:${dana.ports.udp}`)).ok);
    assert.ok((await dana.api.connectByIp(`127.0.0.1:${ls.discovery.port}`)).ok);
    await dana.waitFor((s) => s.peers.find((p) => p.id === ls.self.id), 'cluster visible to the peer');
    a.ctl.onFocus();
    b.ctl.onFocus(); // the client window is the routing target

    // At the instant the notice is delivered, look into the window's own snapshot (what the host's toast code does).
    let seen: PromptView | undefined | 'no-notice' = 'no-notice';
    const sub = b.ctl.onEvent((e: EngineEvent) => {
      if (e.type === 'notice' && e.notice.kind === 'incoming' && e.notice.windowId === b.id) {
        const n = e.notice as Extract<Notice, { kind: 'incoming' }>;
        seen = b.ctl.getSnapshot().prompts.find((p) => p.id === n.promptId);
      }
    });
    const src = makeTmp('ofsrc');
    makeTree(src, { 'f.txt': 'hi' });
    const sent = await dana.api.send(dana.findPeer('Cluster')!.id, { kind: 'paths', paths: [path.join(src, 'f.txt')] });
    assert.ok(sent.ok);
    await waitFor(() => seen !== 'no-notice', 10_000, 'the incoming notice in the client window');
    sub.dispose();
    assert.ok(seen && seen !== 'no-notice', 'the prompt was in the client snapshot when the notice arrived');
    await dana.api.cancelTransfer(sent.ok ? sent.transferId : '');
  });
});
