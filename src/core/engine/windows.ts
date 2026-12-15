// Window registry: which windows are attached to the engine, their panel visibility and focus, and
// which one is the most recently focused (the routing target for prompts, spec §3.7).

export interface WindowState {
  id: string;
  attachSeq: number;
  /** 0 = never focused. Strictly increasing across windows, so ties cannot happen. */
  focusSeq: number;
  /** Wall-clock ms of the last focus (diagnostics; ordering uses focusSeq). */
  focusAt: number;
  visible: boolean;
  focused: boolean;
}

export class WindowRegistry {
  private readonly map = new Map<string, WindowState>();
  private seq = 0;

  get size(): number {
    return this.map.size;
  }

  has(id: string): boolean {
    return this.map.has(id);
  }

  get(id: string): WindowState | undefined {
    return this.map.get(id);
  }

  list(): WindowState[] {
    return [...this.map.values()];
  }

  add(id: string): WindowState {
    const w: WindowState = { id, attachSeq: ++this.seq, focusSeq: 0, focusAt: 0, visible: false, focused: false };
    this.map.set(id, w);
    return w;
  }

  remove(id: string): boolean {
    return this.map.delete(id);
  }

  touchFocus(id: string, nowMs: number): void {
    const w = this.map.get(id);
    if (!w) return;
    w.focusSeq = ++this.seq;
    w.focusAt = nowMs;
  }

  /** The most recently focused window; if none was ever focused, the most recently attached one. */
  target(): string | undefined {
    let best: WindowState | undefined;
    for (const w of this.map.values()) {
      if (!best || w.focusSeq > best.focusSeq || (w.focusSeq === best.focusSeq && w.attachSeq > best.attachSeq)) best = w;
    }
    return best?.id;
  }

  /** §2.1: the refresh runs only while some window has the panel visible AND is focused. */
  anyActive(): boolean {
    for (const w of this.map.values()) if (w.visible && w.focused) return true;
    return false;
  }
}
