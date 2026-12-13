import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { waitFor } from './util';

export interface ChildEvent {
  pid: number;
  ev: string;
  [k: string]: unknown;
}

export interface ChildConfig {
  appName: string;
  storage: string;
  run: string;
  home: string;
}

const SCRIPT = path.join(__dirname, 'race-child.js');

export class Child {
  readonly proc: ChildProcessWithoutNullStreams;
  readonly events: ChildEvent[] = [];
  stderr = '';
  exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  private buf = '';

  constructor(cfg: ChildConfig) {
    this.proc = spawn(process.execPath, [SCRIPT, JSON.stringify(cfg)], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdout.on('data', (c: Buffer) => {
      this.buf += c.toString('utf8');
      let i: number;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        if (line.trim()) this.events.push(JSON.parse(line) as ChildEvent);
      }
    });
    this.proc.stderr.on('data', (c: Buffer) => (this.stderr += c.toString('utf8')));
    this.proc.stdin.on('error', () => undefined);
    this.proc.on('exit', (code, signal) => (this.exited = { code, signal }));
  }

  get pid(): number {
    return this.proc.pid!;
  }

  send(cmd: string): void {
    if (!this.exited) this.proc.stdin.write(cmd + '\n');
  }

  find(pred: (e: ChildEvent) => boolean, from = 0): ChildEvent | undefined {
    return this.events.slice(from).find(pred);
  }

  waitEvent(pred: (e: ChildEvent) => boolean, ms = 10_000, what = 'child event', from = 0): Promise<ChildEvent> {
    return waitFor(() => this.find(pred, from), ms, `${what} (pid ${this.pid}; stderr: ${this.stderr.trim().slice(0, 500)})`);
  }

  async status(): Promise<ChildEvent> {
    const from = this.events.length;
    this.send('status');
    return this.waitEvent((e) => e.ev === 'status', 5000, 'status', from);
  }

  async stop(): Promise<void> {
    if (this.exited) return;
    this.send('exit');
    const t = Date.now();
    while (!this.exited && Date.now() - t < 3000) await new Promise((r) => setTimeout(r, 10));
    if (!this.exited) this.proc.kill('SIGKILL');
    await waitFor(() => this.exited, 5000, 'child exit');
  }

  kill(): void {
    if (!this.exited) this.proc.kill('SIGKILL');
  }
}
