// Client side of the RPC: `RemoteEngine` implements the SAME `EngineApi` as the leader's local window
// handle, so the UI layer (Phase 4) is identical in leader, client and standalone windows.
//
// It keeps a cached snapshot assembled from the leader's section deltas, forwards events, serves the
// leader's `pull` requests for dropped files from locally registered providers, and fails cleanly when
// the leader goes away (transfers are reported failed, prompts withdrawn, calls resolve `link-lost`).

import { randomBytes } from 'node:crypto';
import { IpcError, type IpcPeer, type IpcReply } from '../../hub/ipc';
import type { Disposable, CommandResult, ConnectByIpResult, EngineApi, EngineEvent, EngineSnapshot, ErrorCode, LinkView, Notice, NoticeWarning, PathResult, PromptAnswer, ScanResult, SendSource, SendStartResult, TransferView } from '../engine/types';
import { placeholderSnapshot } from '../engine/placeholder';
import { SNAPSHOT_SECTIONS } from '../engine/types';
import { DEFAULT_LIMITS, type Limits } from '../limits';
import type { PullFn } from '../transfer';
import { EVT_DOWN, EVT_UP, REQ, REQ_DOWN, RpcBad, RPC_VERSION, int, parsePull, shape, str, type V } from './protocol';

export interface RemoteEngineOptions {
  link: IpcPeer;
  windowId: string;
  hubId: string;
  limits?: Limits;
  log?: (message: string) => void;
}

const fail = (code: ErrorCode, error: string): { ok: false; code: ErrorCode; error: string } => ({ ok: false, code, error });

type SectionMap = Record<string, unknown>;

/** The shape the leader sends in `state` events and the hello / resync replies. */
const parseState: V<{ rev: number; base: number; sections: SectionMap }> = (v, what) => {
  const o = shape<{ rev: number; base: number; sections: unknown }>({
    rev: int(0, Number.MAX_SAFE_INTEGER),
    base: int(-1, Number.MAX_SAFE_INTEGER),
    sections: (x) => x,
  })(v, what);
  if (typeof o.sections !== 'object' || o.sections === null || Array.isArray(o.sections)) throw new RpcBad(`${what}.sections must be an object`);
  const known = new Set<string>(SNAPSHOT_SECTIONS);
  for (const k of Object.keys(o.sections)) if (!known.has(k)) throw new RpcBad(`${what} has an unknown section "${k}"`);
  return { rev: o.rev, base: o.base, sections: o.sections as SectionMap };
};

const parseFull: V<{ rev: number; sections: SectionMap }> = (v, what) => {
  const o = shape<{ v: number | undefined; rev: number; sections: unknown }>({
    v: (x) => (x === undefined ? undefined : int(RPC_VERSION, RPC_VERSION)(x, `${what}.v`)),
    rev: int(0, Number.MAX_SAFE_INTEGER),
    sections: (x) => x,
  })(v, what);
  const s = parseState({ rev: o.rev, base: -1, sections: o.sections }, what);
  return { rev: s.rev, sections: s.sections };
};

export class RemoteEngine implements EngineApi {
  readonly windowId: string;
  private readonly link: IpcPeer;
  private readonly limits: Limits;
  private readonly log: (m: string) => void;
  private readonly hubId: string;
  private sections: SectionMap = {};
  private rev = -1;
  private ready = false;
  private closed = false;
  private disposed = false;
  private linkView: LinkView;
  private early: Array<{ rev: number; base: number; sections: SectionMap }> = [];
  private readonly listeners = new Set<(e: EngineEvent) => void>();
  private readonly providers = new Map<string, PullFn>();
  private readonly inflight = new Map<string, AbortController>();
  private panel: { visible: boolean; focused: boolean } | undefined;
  /** onFocus() before hello finished: sent right after it, so the window the user looks at still becomes the routing target. */
  private focusPending = false;
  private resyncing: Promise<void> | undefined;
  private readonly parsePullReq: ReturnType<typeof parsePull>;

  constructor(opts: RemoteEngineOptions) {
    this.link = opts.link;
    this.windowId = opts.windowId;
    this.hubId = opts.hubId;
    this.limits = opts.limits ?? DEFAULT_LIMITS;
    this.log = opts.log ?? (() => undefined);
    this.linkView = { role: 'client', hubId: this.hubId, status: 'connecting', coordinationProblem: false };
    this.parsePullReq = parsePull(this.limits);
    // Register both handlers in the same synchronous block: the IpcPeer holds inbound messages until then.
    this.link.onRequest((method, data) => this.onRequest(method, data));
    this.link.onEvent((method, data) => this.onDownEvent(method, data));
    this.link.onClose(() => this.onLost());
  }

  /** Say hello and load the first snapshot. Rejects if the leader refuses (duplicate window id, bad version). */
  async connect(): Promise<void> {
    const r = await this.link.request(REQ.hello, { v: RPC_VERSION, windowId: this.windowId });
    const full = parseFull(r.data, 'hello reply');
    this.sections = { ...full.sections };
    this.rev = full.rev;
    this.ready = true;
    this.linkView = { ...this.linkView, status: 'ok' };
    // events that raced the reply
    const early = this.early;
    this.early = [];
    for (const s of early) this.applyState(s);
    if (this.panel) this.notifyUp(EVT_UP.panel, this.panel);
    if (this.focusPending) {
      this.focusPending = false;
      this.notifyUp(EVT_UP.focus);
    }
    this.emit({ type: 'state', snapshot: this.getSnapshot() });
  }

  // ---- snapshot / events -----------------------------------------------------------------------

  getSnapshot(): EngineSnapshot {
    // Until the leader answered hello there is nothing real to show: a COMPLETE placeholder, never a partial snapshot.
    if (!this.ready && this.rev < 0) return placeholderSnapshot(this.linkView, 0, this.limits);
    const out: Record<string, unknown> = { rev: Math.max(0, this.rev), link: { ...this.linkView } };
    for (const k of SNAPSHOT_SECTIONS) {
      const v = this.sections[k];
      if (v !== null && v !== undefined) out[k] = v;
    }
    return out as unknown as EngineSnapshot;
  }

  onEvent(listener: (e: EngineEvent) => void): Disposable {
    this.listeners.add(listener);
    return { dispose: () => void this.listeners.delete(listener) };
  }

  private emit(e: EngineEvent): void {
    for (const l of [...this.listeners]) {
      try {
        l(e);
      } catch (ex) {
        this.log(`event listener threw: ${String(ex)}`);
      }
    }
  }

  private onDownEvent(method: string, data: unknown): void {
    try {
      switch (method) {
        case EVT_DOWN.state: {
          const s = parseState(data, 'state');
          if (!this.ready) this.early.push(s);
          else this.applyState(s);
          return;
        }
        case EVT_DOWN.progress: {
          const d = shape<{ transferId: string; bytes: number; totalBytes: number }>({
            transferId: str(64, 1),
            bytes: int(0, Number.MAX_SAFE_INTEGER),
            totalBytes: int(0, Number.MAX_SAFE_INTEGER),
          })(data, 'progress');
          if (!this.ready) return;
          const t = (this.sections.transfers as TransferView[] | undefined)?.find((x) => x.id === d.transferId);
          if (t) this.sections = { ...this.sections, transfers: (this.sections.transfers as TransferView[]).map((x) => (x === t ? { ...x, bytes: d.bytes, totalBytes: d.totalBytes } : x)) };
          this.emit({ type: 'progress', ...d });
          return;
        }
        case EVT_DOWN.notice:
          this.emit({ type: 'notice', notice: parseNotice(data) });
          return;
        case EVT_DOWN.pullAbort: {
          const d = shape<{ ref: string; seq: number }>({ ref: str(64, 1), seq: int(0, Number.MAX_SAFE_INTEGER) })(data, 'pullAbort');
          this.inflight.get(`${d.ref}:${d.seq}`)?.abort();
          return;
        }
        case EVT_DOWN.pullEnd: {
          const d = shape<{ ref: string }>({ ref: str(64, 1) })(data, 'pullEnd');
          this.providers.delete(d.ref);
          return;
        }
        default:
          this.log(`rpc client: unknown event ${method.slice(0, 64)}`);
      }
    } catch (e) {
      this.log(`rpc client: bad event ${method.slice(0, 64)}: ${String(e)}`);
      if (method === EVT_DOWN.state) void this.resync();
    }
  }

  private applyState(s: { rev: number; base: number; sections: SectionMap }): void {
    if (s.rev <= this.rev) return;
    if (s.base !== this.rev) {
      void this.resync(); // a gap: the next full snapshot repairs it
      return;
    }
    this.sections = { ...this.sections, ...s.sections };
    this.rev = s.rev;
    this.emit({ type: 'state', snapshot: this.getSnapshot() });
  }

  private resync(): Promise<void> {
    this.resyncing ??= (async () => {
      try {
        const r = await this.link.request(REQ.resync);
        const full = parseFull(r.data, 'resync reply');
        this.sections = { ...full.sections };
        this.rev = full.rev;
        this.emit({ type: 'state', snapshot: this.getSnapshot() });
      } catch (e) {
        this.log(`rpc client: resync failed: ${String(e)}`);
      } finally {
        this.resyncing = undefined;
      }
    })();
    return this.resyncing;
  }

  // ---- leader gone -------------------------------------------------------------------------------

  private onLost(): void {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    for (const c of this.inflight.values()) c.abort();
    this.inflight.clear();
    this.providers.clear();
    // Fail cleanly: every transfer we knew about is over, every prompt is withdrawn.
    const transfers = (this.sections.transfers as TransferView[] | undefined) ?? [];
    const prompts = (this.sections.prompts as Array<{ id: string }> | undefined) ?? [];
    for (const t of transfers) {
      this.emit({
        type: 'notice',
        notice: {
          kind: 'transfer-result',
          direction: t.direction,
          transferId: t.id,
          ok: false,
          status: 'connection-lost',
          message: 'OpenFile lost its connection to the window that manages transfers, so the transfer stopped.',
          peerId: t.peerId,
          peerLabel: t.peerLabel,
          windowId: t.windowId,
        },
      });
    }
    for (const p of prompts) this.emit({ type: 'notice', notice: { kind: 'incoming-withdrawn', promptId: p.id, reason: 'closed' } });
    if (this.rev < 0) {
      // never got a snapshot: the placeholder (already "connecting") is all there is
      this.linkView = { ...this.linkView, status: 'connecting' };
      this.emit({ type: 'state', snapshot: this.getSnapshot() });
      return;
    }
    this.sections = {
      ...this.sections,
      phase: 'starting',
      online: false,
      offlineReason: 'starting',
      peers: [],
      transfers: [],
      prompts: [],
      queued: 0,
      connecting: [],
    };
    this.linkView = { ...this.linkView, status: 'connecting' };
    this.rev++;
    this.emit({ type: 'state', snapshot: this.getSnapshot() });
  }

  /** The controller is done with this proxy (the hub moved on): fail whatever is still open, once. */
  abandon(): void {
    this.onLost();
  }

  /** The controller reports a link that could not be re-established. */
  setLinkStatus(status: LinkView['status']): void {
    this.linkView = { ...this.linkView, status };
    this.emit({ type: 'state', snapshot: this.getSnapshot() });
  }

  // ---- leader -> client: pull ----------------------------------------------------------------------

  private async onRequest(method: string, data: unknown): Promise<IpcReply | void> {
    if (method !== REQ_DOWN.pull) throw new RpcBad(`unknown method "${method.slice(0, 64)}"`);
    const d = this.parsePullReq(data, 'pull');
    const provider = this.providers.get(d.ref);
    if (!provider) throw new RpcBad('unknown reference');
    const key = `${d.ref}:${d.seq}`;
    if (this.inflight.has(key)) throw new RpcBad('duplicate pull');
    const ac = new AbortController();
    this.inflight.set(key, ac);
    try {
      const res = await provider(d.seq, d.entryIndex, d.offset, d.maxBytes, ac.signal);
      if (ac.signal.aborted) throw new Error('aborted');
      if (!res || !(res.payload instanceof Uint8Array) || res.payload.length > this.limits.ipc.maxPayloadBytes) throw new Error('bad pull result');
      return { data: { segments: res.segments.map((s) => ({ entryIndex: s.entryIndex, offset: s.offset, length: s.length })) }, payload: res.payload };
    } finally {
      this.inflight.delete(key);
    }
  }

  // ---- calls -------------------------------------------------------------------------------------

  private async call<T>(method: string, data?: unknown): Promise<T | { ok: false; code: ErrorCode; error: string }> {
    if (this.disposed) return fail('unavailable', 'This window is no longer attached to OpenFile.');
    if (this.closed || !this.ready) return fail('link-lost', 'OpenFile is reconnecting. Try again in a moment.');
    try {
      const r = await this.link.request<T>(method, data);
      const d = r.data;
      if (typeof d !== 'object' || d === null || typeof (d as { ok?: unknown }).ok !== 'boolean') return fail('failed', 'OpenFile sent an unexpected reply.');
      return d;
    } catch (e) {
      if (e instanceof IpcError) {
        if (e.code === 'closed') return fail('link-lost', 'OpenFile lost its connection. Try again in a moment.');
        if (e.code === 'timeout') return fail('unavailable', "OpenFile didn't answer in time.");
        // The raw text (e.g. "bad_request: ...") is for the log; the UI gets a sentence.
        this.log(`rpc client: ${method} failed: ${e.message}`);
        if (/^bad_request/.test(e.message)) return fail('bad-request', "OpenFile couldn't understand that request.");
        return fail('failed', "OpenFile couldn't complete that. Try again.");
      }
      this.log(`rpc client: ${method} failed: ${String(e)}`);
      return fail('failed', "OpenFile couldn't complete that. Try again.");
    }
  }

  private notifyUp(method: string, data?: unknown): void {
    if (this.closed || this.disposed) return;
    try {
      void this.link.notify(method, data);
    } catch (e) {
      this.log(`rpc client: notify ${method} failed: ${String(e)}`);
    }
  }

  setPanelVisible(visible: boolean, focused: boolean): void {
    this.panel = { visible: !!visible, focused: !!focused };
    if (this.ready) this.notifyUp(EVT_UP.panel, this.panel);
  }

  onFocus(): void {
    if (this.ready) this.notifyUp(EVT_UP.focus);
    else if (!this.closed && !this.disposed) this.focusPending = true;
  }

  async refresh(): Promise<void> {
    await this.call(REQ.refresh);
  }

  setName(name: string): Promise<CommandResult> {
    return this.call(REQ.setName, { name }) as Promise<CommandResult>;
  }
  setDiscoverable(discoverable: boolean): Promise<CommandResult> {
    return this.call(REQ.setDiscoverable, { on: discoverable }) as Promise<CommandResult>;
  }
  connectByIp(text: string): Promise<ConnectByIpResult> {
    return this.call(REQ.connectByIp, { text }) as Promise<ConnectByIpResult>;
  }
  forgetDevice(deviceId: string): Promise<CommandResult> {
    return this.call(REQ.forgetDevice, { id: deviceId }) as Promise<CommandResult>;
  }
  clearHistory(): Promise<CommandResult> {
    return this.call(REQ.clearHistory) as Promise<CommandResult>;
  }
  retry(): Promise<CommandResult> {
    return this.call(REQ.retry) as Promise<CommandResult>;
  }
  dismissWarning(code: NoticeWarning): Promise<CommandResult> {
    return this.call(REQ.dismissWarning, { code }) as Promise<CommandResult>;
  }
  scanPaths(paths: string[]): Promise<ScanResult> {
    return this.call(REQ.scanPaths, { paths }) as Promise<ScanResult>;
  }
  confirmCode(transferId: string, matches: boolean): Promise<CommandResult> {
    return this.call(REQ.confirmCode, { transferId, matches }) as Promise<CommandResult>;
  }
  cancelTransfer(transferId: string): Promise<CommandResult> {
    return this.call(REQ.cancelTransfer, { transferId }) as Promise<CommandResult>;
  }
  answerPrompt(promptId: string, answer: PromptAnswer): Promise<CommandResult> {
    return this.call(REQ.answerPrompt, { promptId, answer }) as Promise<CommandResult>;
  }
  resolveHistoryPath(historyId: string, action: 'reveal' | 'open', index?: number): Promise<PathResult> {
    return this.call(REQ.resolveHistoryPath, { historyId, action, ...(index === undefined ? {} : { index }) }) as Promise<PathResult>;
  }

  async send(peerId: string, source: SendSource): Promise<SendStartResult> {
    if (source.kind === 'paths') return (await this.call(REQ.send, { peerId, source: { kind: 'paths', paths: source.paths } })) as SendStartResult;
    const ref = randomBytes(12).toString('hex');
    this.providers.set(ref, source.pull);
    const r = (await this.call(REQ.send, { peerId, source: { kind: 'pulled', items: source.items, ref } })) as SendStartResult;
    if (!r.ok) this.providers.delete(ref);
    return r;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const c of this.inflight.values()) c.abort();
    this.inflight.clear();
    this.providers.clear();
    this.listeners.clear();
    // The link belongs to the hub (it is closed when the hub is disposed); the leader notices this window leave then.
  }
}

function parseNotice(data: unknown): Notice {
  // Notices come from the authenticated leader; check the discriminator and keep the rest as is.
  if (typeof data !== 'object' || data === null || typeof (data as { kind?: unknown }).kind !== 'string') throw new RpcBad('notice must have a kind');
  const kind = (data as { kind: string }).kind;
  if (!['first-run', 'warning', 'incoming', 'incoming-withdrawn', 'transfer-result'].includes(kind)) throw new RpcBad('unknown notice kind');
  return data as Notice;
}
