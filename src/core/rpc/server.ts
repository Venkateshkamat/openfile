// Leader side of the RPC (spec §3.7): serves Engine methods to client windows over the hub's IpcPeer
// and broadcasts a compact state snapshot (changed sections only) plus progress and notices.
//
// Security properties (spec §9):
//   * a window's identity is the CONNECTION it said `hello` on: no message field can name another window;
//   * `hello` refuses a window id that is already attached (no impersonation by re-using an id);
//   * every inbound message is validated strictly (requestParsers); unknown methods / shapes are errors;
//   * paths never come from a client for Reveal/Open (history ids only); disk-path sends are the window's
//     own request, validated (absolute, bounded) by the engine.

import type { IpcPeer, IpcReply } from '../../hub/ipc';
import type { Engine } from '../engine/engine';
import { SNAPSHOT_SECTIONS, type EngineApi, type EngineEvent, type EngineSnapshot, type Notice } from '../engine/types';
import { DEFAULT_LIMITS, type Limits } from '../limits';
import type { PullFn } from '../transfer';
import { EVT_DOWN, EVT_UP, REQ, REQ_DOWN, RpcBad, parseSegments, requestParsers, RPC_VERSION } from './protocol';

export interface RpcServerOptions {
  engine: Engine;
  limits?: Limits;
  log?: (message: string) => void;
}

/** Wire form of a snapshot: the independently diffed sections (absent optional sections travel as null). */
export type SectionMap = Record<string, unknown>;

export function sectionsOf(s: EngineSnapshot): SectionMap {
  const out: SectionMap = {};
  for (const k of SNAPSHOT_SECTIONS) {
    const v = (s as unknown as Record<string, unknown>)[k];
    out[k] = v === undefined ? null : v;
  }
  return out;
}

interface Session {
  peer: IpcPeer;
  windowId: string | undefined;
  handle: EngineApi | undefined;
  /** JSON of the last section values this client has. */
  last: Map<string, string>;
  lastRev: number;
  /** pull refs of this window's pulled sends: ref -> transferId (once known). */
  refs: Map<string, string | undefined>;
}

export class RpcServer {
  private readonly engine: Engine;
  private readonly limits: Limits;
  private readonly log: (m: string) => void;
  private readonly parse: ReturnType<typeof requestParsers>;
  private readonly sessions = new Set<Session>();
  private readonly sub: { dispose(): void };
  private disposed = false;

  constructor(opts: RpcServerOptions) {
    this.engine = opts.engine;
    this.limits = opts.limits ?? DEFAULT_LIMITS;
    this.log = opts.log ?? (() => undefined);
    this.parse = requestParsers(this.limits);
    this.sub = this.engine.onEvent((e) => this.onEngineEvent(e));
  }

  /** Number of windows that completed `hello`. */
  get windowCount(): number {
    let n = 0;
    for (const s of this.sessions) if (s.handle) n++;
    return n;
  }

  /** Serve one authenticated client connection. Registers handlers synchronously (messages are held until then). */
  attach(peer: IpcPeer): { dispose(): void } {
    const s: Session = { peer, windowId: undefined, handle: undefined, last: new Map(), lastRev: -1, refs: new Map() };
    this.sessions.add(s);
    peer.onRequest((method, data, payload) => this.onRequest(s, method, data, payload));
    peer.onEvent((method, data) => this.onEvent(s, method, data));
    peer.onClose(() => this.drop(s));
    return { dispose: () => this.drop(s) };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sub.dispose();
    for (const s of [...this.sessions]) this.drop(s);
  }

  private drop(s: Session): void {
    if (!this.sessions.delete(s)) return;
    s.handle?.dispose(); // detaches the window: prompts re-route, an unanswered code question cancels its transfer
    s.handle = undefined;
    s.refs.clear();
  }

  // ---- inbound ---------------------------------------------------------------------------------

  private async onRequest(s: Session, method: string, data: unknown, _payload: Buffer): Promise<IpcReply | void> {
    const p = this.parse;
    if (method === REQ.hello) {
      const h = p.hello(data, 'hello');
      if (s.handle) throw new RpcBad('already said hello');
      if (this.engine.hasWindow(h.windowId)) throw new RpcBad('window id already in use');
      let handle: EngineApi;
      try {
        handle = this.engine.window(h.windowId);
      } catch (e) {
        throw new RpcBad(e instanceof Error ? e.message : 'cannot attach');
      }
      s.windowId = h.windowId;
      s.handle = handle;
      const snap = this.engine.getSnapshot();
      this.markSent(s, snap, true);
      s.lastRev = snap.rev;
      return { data: { v: RPC_VERSION, rev: snap.rev, sections: sectionsOf(snap) } };
    }
    const handle = s.handle;
    if (!handle) throw new RpcBad('say hello first');
    switch (method) {
      case REQ.resync: {
        p.none(data, 'resync');
        const snap = this.engine.getSnapshot();
        this.markSent(s, snap, true);
        s.lastRev = snap.rev;
        return { data: { rev: snap.rev, sections: sectionsOf(snap) } };
      }
      case REQ.refresh:
        p.none(data, 'refresh');
        await handle.refresh();
        return { data: { ok: true } };
      case REQ.setName:
        return { data: await handle.setName(p.setName(data, 'setName').name) };
      case REQ.setDiscoverable:
        return { data: await handle.setDiscoverable(p.setDiscoverable(data, 'setDiscoverable').on) };
      case REQ.connectByIp:
        return { data: await handle.connectByIp(p.connectByIp(data, 'connectByIp').text) };
      case REQ.forgetDevice:
        return { data: await handle.forgetDevice(p.device(data, 'forgetDevice').id) };
      case REQ.clearHistory:
        p.none(data, 'clearHistory');
        return { data: await handle.clearHistory() };
      case REQ.retry:
        p.none(data, 'retry');
        return { data: await handle.retry() };
      case REQ.dismissWarning:
        return { data: await handle.dismissWarning(p.warning(data, 'dismissWarning').code) };
      case REQ.scanPaths:
        return { data: await handle.scanPaths(p.scanPaths(data, 'scanPaths').paths) };
      case REQ.send:
        return { data: await this.doSend(s, handle, p.send(data, 'send')) };
      case REQ.confirmCode: {
        const d = p.confirmCode(data, 'confirmCode');
        return { data: await handle.confirmCode(d.transferId, d.matches) };
      }
      case REQ.cancelTransfer:
        return { data: await handle.cancelTransfer(p.transfer(data, 'cancelTransfer').transferId) };
      case REQ.answerPrompt: {
        const d = p.answerPrompt(data, 'answerPrompt');
        return { data: await handle.answerPrompt(d.promptId, d.answer) };
      }
      case REQ.resolveHistoryPath: {
        const d = p.historyPath(data, 'resolveHistoryPath');
        return { data: await handle.resolveHistoryPath(d.historyId, d.action, d.index) };
      }
      default:
        throw new RpcBad(`unknown method "${method.slice(0, 64)}"`);
    }
  }

  private onEvent(s: Session, method: string, data: unknown): void {
    const handle = s.handle;
    if (!handle) return; // events before hello are ignored
    try {
      if (method === EVT_UP.panel) {
        const d = this.parse.panel(data, 'panel');
        handle.setPanelVisible(d.visible, d.focused);
      } else if (method === EVT_UP.focus) {
        this.parse.none(data, 'focus');
        handle.onFocus();
      } else {
        this.log(`rpc: unknown event ${method.slice(0, 64)}`);
      }
    } catch (e) {
      this.log(`rpc: bad event ${method.slice(0, 64)}: ${String(e)}`);
    }
  }

  // ---- send with pulled items ---------------------------------------------------------------------

  private async doSend(s: Session, handle: EngineApi, d: ReturnType<ReturnType<typeof requestParsers>['send']>): Promise<unknown> {
    if (d.source.kind === 'paths') return handle.send(d.peerId, { kind: 'paths', paths: d.source.paths });
    const ref = d.source.ref;
    if (s.refs.has(ref)) throw new RpcBad('reference already in use');
    s.refs.set(ref, undefined);
    const r = await handle.send(d.peerId, { kind: 'pulled', items: d.source.items, pull: this.makePull(s, ref) });
    if (r.ok) s.refs.set(ref, r.transferId);
    else {
      s.refs.delete(ref);
      this.tell(s, EVT_DOWN.pullEnd, { ref });
    }
    return r;
  }

  /** Pulls run from the leader to the originating window via request(): chunk timeout 30 s, abort honoured. */
  private makePull(s: Session, ref: string): PullFn {
    return async (seq, entryIndex, offset, maxBytes, signal) => {
      if (s.peer.closed) throw new Error('window closed');
      const onAbort = (): void => this.tell(s, EVT_DOWN.pullAbort, { ref, seq });
      if (signal?.aborted) throw new Error('aborted');
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const res = await s.peer.request(REQ_DOWN.pull, { ref, seq, entryIndex, offset, maxBytes }, { chunk: true });
        const segments = parseSegments(res.data, 'pull reply');
        return { segments, payload: res.payload };
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    };
  }

  private tell(s: Session, method: string, data: unknown): void {
    if (s.peer.closed) return;
    try {
      void s.peer.notify(method, data);
    } catch (e) {
      this.log(`rpc: notify ${method} failed: ${String(e)}`);
    }
  }

  // ---- outbound -------------------------------------------------------------------------------------

  private markSent(s: Session, snap: EngineSnapshot, full: boolean): SectionMap {
    const sections = sectionsOf(snap);
    const changed: SectionMap = {};
    for (const k of Object.keys(sections)) {
      const j = JSON.stringify(sections[k]);
      if (full || s.last.get(k) !== j) {
        s.last.set(k, j);
        changed[k] = sections[k];
      }
    }
    return changed;
  }

  private onEngineEvent(e: EngineEvent): void {
    if (this.disposed) return;
    if (e.type === 'notice') {
      // A notice may refer to snapshot content ("incoming" names a prompt, "transfer-result" a history entry), and state
      // events are throttled: forwarded at once, a notice would reach a client window BEFORE the state it talks about.
      // The engine raises a notice just before it marks its state dirty, so wait one microtask, emit the pending state
      // (every session gets it, in order), and only then forward the notice. A notice is never ahead of its state.
      const notice = e.notice;
      queueMicrotask(() => {
        if (this.disposed) return;
        this.engine.flushNow();
        this.forwardNotice(notice);
      });
      return;
    }
    for (const s of [...this.sessions]) {
      if (!s.handle || s.peer.closed) continue;
      if (e.type === 'state') {
        if (e.snapshot.rev <= s.lastRev) continue;
        const base = s.lastRev;
        const changed = this.markSent(s, e.snapshot, false);
        if (Object.keys(changed).length === 0) continue;
        s.lastRev = e.snapshot.rev;
        this.tell(s, EVT_DOWN.state, { rev: e.snapshot.rev, base, sections: changed });
      } else {
        this.tell(s, EVT_DOWN.progress, { transferId: e.transferId, bytes: e.bytes, totalBytes: e.totalBytes });
      }
    }
  }

  private forwardNotice(n: Notice): void {
    for (const s of [...this.sessions]) {
      if (!s.handle || s.peer.closed) continue;
      this.tell(s, EVT_DOWN.notice, n);
      this.onNotice(s, n);
    }
  }

  /** A pulled send is over: the window can drop its provider. */
  private onNotice(s: Session, n: Notice): void {
    if (n.kind !== 'transfer-result' || n.direction !== 'send') return;
    for (const [ref, tid] of s.refs) {
      if (tid === n.transferId) {
        s.refs.delete(ref);
        this.tell(s, EVT_DOWN.pullEnd, { ref });
      }
    }
  }
}
