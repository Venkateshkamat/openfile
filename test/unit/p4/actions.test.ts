import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import type { CommandResult, EngineApi, PathResult, SendSource, SendStartResult } from '../../../src/core/engine/types';
import { FakeScheduler } from '../../../src/core/scheduler';
import { Actions, STARTING, type HostUi } from '../../../src/host/actions';
import type { HostMessage, Request } from '../../../src/host/protocol';
import { PullServicer } from '../../../src/host/pull';
import { DiskStaging } from '../../../src/host/staging';
import { snap, transfer } from './fixtures';

const OK: CommandResult = { ok: true };
const DEV = 'a1f3'.padEnd(32, '0');

function rig(over: Partial<Record<string, unknown>> = {}) {
  const calls: Array<[string, ...unknown[]]> = [];
  const posted: HostMessage[] = [];
  const uiCalls: string[] = [];
  let sendResult: SendStartResult = { ok: true, transferId: 'tx1' };
  let pickResult: string[] | undefined = ['/x/a.txt'];
  const engine = {
    setName: async (n: string) => (calls.push(['setName', n]), OK),
    setDiscoverable: async (on: boolean) => (calls.push(['setDiscoverable', on]), OK),
    retry: async () => (calls.push(['retry']), OK),
    refresh: async () => void calls.push(['refresh']),
    dismissWarning: async (c: string) => (calls.push(['dismissWarning', c]), OK),
    forgetDevice: async (id: string) => (calls.push(['forgetDevice', id]), OK),
    clearHistory: async () => (calls.push(['clearHistory']), OK),
    connectByIp: async (t: string) => (calls.push(['connectByIp', t]), { ok: true as const, ip: '10.0.0.5', port: 41917 }),
    confirmCode: async (id: string, m: boolean) => (calls.push(['confirmCode', id, m]), OK),
    cancelTransfer: async (id: string) => (calls.push(['cancelTransfer', id]), OK),
    answerPrompt: async (id: string, a: string) => (calls.push(['answerPrompt', id, a]), OK),
    scanPaths: async (paths: string[]) => ({ ok: true as const, itemCount: paths.length, entryCount: paths.length, totalBytes: 5 * paths.length, topLevel: paths.map((p) => ({ name: p.split('/').pop()!, kind: 'file' as const, size: 5 })), skipped: { symlinks: 0, special: 0 }, overLimit: null }),
    send: async (peer: string, src: SendSource) => (calls.push(['send', peer, src]), sendResult),
    resolveHistoryPath: async (id: string, action: string): Promise<PathResult> => (calls.push(['resolve', id, action]), { ok: true, path: '/dl/f.txt', isFile: id !== 'dir' }),
    ...over,
  } as unknown as EngineApi;
  const ui: HostUi = {
    chooseFiles: async () => (uiCalls.push('choose'), pickResult),
    reveal: async (p) => void uiCalls.push(`reveal:${p}`),
    open: async (p) => void uiCalls.push(`open:${p}`),
    openSettings: async () => void uiCalls.push('settings'),
  };
  const sched = new FakeScheduler();
  const pull = new PullServicer({ scheduler: sched, post: (m) => (posted.push(m), true) });
  const staging = new DiskStaging(engine);
  let current: EngineApi | undefined = engine;
  const actions = new Actions({ engine: () => current, ui, staging, pull, post: (m) => void posted.push(m) });
  return { actions, calls, posted, uiCalls, staging, pull, setEngine: (e: EngineApi | undefined) => (current = e), setSend: (r: SendStartResult) => (sendResult = r), setPick: (p: string[] | undefined) => (pickResult = p) };
}

const req = (r: Record<string, unknown>, id = 1): Request => ({ ...r, reqId: id }) as unknown as Request;

describe('p4 request handling (webview -> engine)', () => {
  it('forwards simple commands to the engine and returns plain results', async () => {
    const { actions, calls } = rig();
    assert.deepEqual(await actions.handle(req({ type: 'set-name', name: 'Sam' })), { ok: true });
    await actions.handle(req({ type: 'set-discoverable', on: false }));
    await actions.handle(req({ type: 'retry' }));
    await actions.handle(req({ type: 'dismiss-warning', code: 'key-file' }));
    await actions.handle(req({ type: 'forget-device', deviceId: DEV }));
    await actions.handle(req({ type: 'confirm-code', transferId: 't', matches: false }));
    await actions.handle(req({ type: 'cancel-transfer', transferId: 't' }));
    await actions.handle(req({ type: 'answer-prompt', promptId: 'p', answer: 'accept-verified' }));
    await actions.handle(req({ type: 'clear-history' }));
    assert.deepEqual(calls.map((c) => c[0]), ['setName', 'setDiscoverable', 'retry', 'dismissWarning', 'forgetDevice', 'confirmCode', 'cancelTransfer', 'answerPrompt', 'clearHistory']);
    assert.deepEqual(calls[7], ['answerPrompt', 'p', 'accept-verified']);
  });

  it('engine failures become short sentences, never throw', async () => {
    const { actions } = rig({ setName: async () => ({ ok: false, code: 'invalid-name', error: 'Pick a shorter name.' }) });
    assert.deepEqual(await actions.handle(req({ type: 'set-name', name: 'x' })), { ok: false, error: 'Pick a shorter name.' });
    const boom = rig({ retry: async () => { throw new Error('secret internals'); } });
    const r = await boom.actions.handle(req({ type: 'retry' }));
    assert.equal(r.ok, false);
    assert.ok(!('error' in r) || !/secret internals/.test((r as { error: string }).error), 'raw errors never reach the webview');
  });

  it('before the engine exists, requests answer "still starting" (but the host-side ones still work)', async () => {
    const { actions, setEngine, uiCalls } = rig();
    setEngine(undefined);
    assert.deepEqual(await actions.handle(req({ type: 'set-name', name: 'Sam' })), { ok: false, error: STARTING });
    assert.deepEqual(await actions.handle(req({ type: 'open-settings' })), { ok: true });
    assert.deepEqual(uiCalls, ['settings']);
    assert.deepEqual(await actions.handle(req({ type: 'choose-files' })), { ok: false, error: STARTING });
  });

  it('connect-by-ip returns the parsed address', async () => {
    const { actions } = rig();
    assert.deepEqual(await actions.handle(req({ type: 'connect-ip', text: '10.0.0.5' })), { ok: true, data: { ip: '10.0.0.5', port: 41917 } });
  });

  it('choose-files: the dialog runs in the host, the paths stay there, the webview gets a view', async () => {
    const { actions, posted, staging, setPick } = rig();
    const r = await actions.handle(req({ type: 'choose-files' }));
    assert.ok(r.ok);
    const staged = posted.find((m) => m.type === 'staged') as Extract<HostMessage, { type: 'staged' }>;
    assert.equal(staged.staged?.items[0]?.name, 'a.txt');
    assert.ok(!JSON.stringify(posted).includes('/x/'), 'no path was posted to the webview');
    assert.deepEqual([...staging.stagedPaths], ['/x/a.txt']);
    setPick(undefined);
    assert.deepEqual(await actions.handle(req({ type: 'choose-files' })), { ok: true, data: { cancelled: true } });
    assert.equal(staging.stagedPaths.length, 1, 'a cancelled dialog changes nothing');
  });

  it('remove-staged / clear-staged update the host selection and tell the webview', async () => {
    const { actions, posted, staging } = rig();
    await actions.handle(req({ type: 'choose-files' }));
    await actions.handle(req({ type: 'clear-staged' }));
    assert.equal(staging.isEmpty, true);
    assert.deepEqual(posted.at(-1), { type: 'staged', staged: null });
  });

  it('send (disk): uses the host paths, clears the staging after a successful start', async () => {
    const { actions, calls, staging, posted } = rig();
    await actions.handle(req({ type: 'choose-files' }));
    const r = await actions.handle(req({ type: 'send', peerId: DEV, source: { kind: 'disk' } }));
    assert.deepEqual(r, { ok: true, data: { transferId: 'tx1' } });
    assert.deepEqual(calls.at(-1), ['send', DEV, { kind: 'paths', paths: ['/x/a.txt'] }]);
    assert.equal(staging.isEmpty, true);
    assert.deepEqual(posted.at(-1), { type: 'staged', staged: null });
  });

  it('send (disk) with nothing staged says so; a refused send keeps the selection', async () => {
    const { actions, staging, setSend } = rig();
    assert.deepEqual(await actions.handle(req({ type: 'send', peerId: DEV, source: { kind: 'disk' } })), { ok: false, error: 'Choose files first.' });
    await actions.handle(req({ type: 'choose-files' }));
    setSend({ ok: false, code: 'source', error: 'a.txt changed.' });
    assert.deepEqual(await actions.handle(req({ type: 'send', peerId: DEV, source: { kind: 'disk' } })), { ok: false, error: 'a.txt changed.' });
    assert.equal(staging.stagedPaths.length, 1);
  });

  it('send (dropped): builds a pulled source whose pulls go to the webview, and releases it when the transfer ends', async () => {
    const { actions, calls, posted, pull } = rig();
    const r = await actions.handle(req({ type: 'send', peerId: DEV, source: { kind: 'dropped', srcId: 5, items: [{ segments: ['a.txt'], kind: 'file', size: 4 }] } }));
    assert.deepEqual(r, { ok: true, data: { transferId: 'tx1' } });
    const sent = calls.at(-1) as [string, string, Extract<SendSource, { kind: 'pulled' }>];
    assert.equal(sent[2].kind, 'pulled');
    assert.deepEqual(sent[2].items, [{ segments: ['a.txt'], kind: 'file', size: 4 }]);
    // The engine pulls: the request goes to the webview.
    const p = sent[2].pull(0, 0, 0, 4);
    assert.deepEqual(posted.at(-1), { type: 'pull', srcId: 5, seq: 0, entryIndex: 0, offset: 0, maxBytes: 4 });
    assert.equal(actions.trackedSources, 1);
    // The transfer ends: pending pulls fail and the webview is told to drop its Files.
    actions.transferEnded('tx1');
    await assert.rejects(p);
    assert.deepEqual(posted.at(-1), { type: 'source-end', srcId: 5 });
    assert.equal(actions.trackedSources, 0);
    assert.equal(pull.openSources, 0);
  });

  it('send (dropped) that the engine refuses closes the source at once', async () => {
    const { actions, posted, setSend } = rig();
    setSend({ ok: false, code: 'source', error: 'Too big.' });
    const r = await actions.handle(req({ type: 'send', peerId: DEV, source: { kind: 'dropped', srcId: 2, items: [{ segments: ['a'], kind: 'file', size: 1 }] } }));
    assert.deepEqual(r, { ok: false, error: 'Too big.' });
    assert.deepEqual(posted.at(-1), { type: 'source-end', srcId: 2 });
    assert.equal(actions.trackedSources, 0);
  });

  it('a tracked source is also released when its transfer disappears from the snapshot (leader lost)', async () => {
    const { actions, posted } = rig();
    await actions.handle(req({ type: 'send', peerId: DEV, source: { kind: 'dropped', srcId: 3, items: [{ segments: ['a'], kind: 'file', size: 1 }] } }));
    actions.onSnapshot(snap()); // not seen yet: a stale snapshot must not release it
    assert.equal(actions.trackedSources, 1);
    actions.onSnapshot(snap({ transfers: [transfer({ id: 'tx1' })] }));
    assert.equal(actions.trackedSources, 1);
    actions.onSnapshot(snap({ transfers: [] }));
    assert.equal(actions.trackedSources, 0);
    assert.deepEqual(posted.at(-1), { type: 'source-end', srcId: 3 });
  });

  it('history actions: Reveal by history id; Open only for a single file, in the editor', async () => {
    const { actions, uiCalls } = rig();
    assert.ok((await actions.handle(req({ type: 'history-action', historyId: 'h1', action: 'reveal' }))).ok);
    assert.ok((await actions.handle(req({ type: 'history-action', historyId: 'h1', action: 'open' }))).ok);
    assert.deepEqual(uiCalls, ['reveal:/dl/f.txt', 'open:/dl/f.txt']);
    const r = await actions.handle(req({ type: 'history-action', historyId: 'dir', action: 'open' }));
    assert.equal(r.ok, false);
    assert.equal(uiCalls.length, 2, 'a folder is never opened');
  });

  it('reset also forgets the host-held disk selection (it belonged to the document that is gone)', async () => {
    const { actions, staging } = rig();
    await actions.handle(req({ type: 'choose-files' }));
    assert.equal(staging.isEmpty, false);
    actions.reset();
    assert.equal(staging.isEmpty, true);
  });

  it('reset (the webview went away) drops tracked sources and fails pending pulls', async () => {
    const { actions, pull } = rig();
    await actions.handle(req({ type: 'send', peerId: DEV, source: { kind: 'dropped', srcId: 3, items: [{ segments: ['a'], kind: 'file', size: 1 }] } }));
    actions.reset();
    assert.equal(actions.trackedSources, 0);
    assert.equal(pull.openSources, 0);
  });
});
