// Display formatting shared by the host (notifications, status bar) and the webview (SI units, like Finder).
// Pure and dependency-free: no DOM, no Node, no vscode.

/** SI units: 1 KB = 1000 B (spec §1). */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1000) return `${Math.round(n)} B`;
  const kb = Math.round(n / 1e3);
  if (n < 1e6 && kb < 1000) return `${kb} KB`;
  const mb = n / 1e6;
  if (n < 1e9 && Number(mb.toFixed(1)) < 1000) return `${mb.toFixed(1)} MB`;
  const gb = n / 1e9;
  if (n < 1e12) return `${gb.toFixed(2)} GB`;
  return `${Math.min(n / 1e12, 999_999).toFixed(2)} TB`;
}

/** "56.0 of 90.2 MB": both numbers in the unit of the total. */
export function formatBytesOf(bytes: number, total: number): string {
  const b = Math.max(0, Math.min(bytes, total));
  const t = formatBytes(total);
  const m = /^([\d.]+) (\S+)$/.exec(t);
  if (!m) return `${formatBytes(b)} of ${t}`;
  const unit = m[2]!;
  const div = unit === 'B' ? 1 : unit === 'KB' ? 1e3 : unit === 'MB' ? 1e6 : unit === 'GB' ? 1e9 : 1e12;
  const decimals = unit === 'B' || unit === 'KB' ? 0 : unit === 'MB' ? 1 : 2;
  const bs = (b / div).toFixed(decimals);
  return `${bs} of ${m[1]} ${unit}`;
}

/** Integer percent 0..100 (never 100 until done is true for an unfinished transfer). */
export function percent(bytes: number, total: number): number {
  if (!(total > 0)) return 0;
  const p = Math.floor((Math.max(0, bytes) / total) * 100);
  return Math.max(0, Math.min(100, p));
}

/** "8 s left", "2 min left", "1 h 5 min left". Returns '' when there is not enough data to say. */
export function formatEta(bytes: number, total: number, startedAt: number, now: number): string {
  const elapsed = (now - startedAt) / 1000;
  if (!(elapsed >= 1) || !(bytes > 0) || !(total > bytes)) return '';
  const rate = bytes / elapsed;
  if (!(rate > 0)) return '';
  const secs = Math.ceil((total - bytes) / rate);
  if (secs < 1) return '';
  if (secs < 60) return `${secs} s left`;
  const mins = Math.ceil(secs / 60);
  if (mins < 60) return `${mins} min left`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h} h left` : `${h} h ${m} min left`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Just now", "5 min ago", "3 h ago", "Yesterday", "Dec 3". */
export function formatRelative(at: number, now: number): string {
  const diff = now - at;
  if (!Number.isFinite(diff) || diff < 45_000) return 'Just now';
  const mins = Math.round(diff / 60_000);
  if (mins < 60) return `${Math.max(1, mins)} min ago`;
  const hours = Math.floor(diff / 3_600_000);
  if (hours < 24) return `${hours} h ago`;
  const d = new Date(at);
  const n = new Date(now);
  const y = new Date(n.getFullYear(), n.getMonth(), n.getDate() - 1);
  if (d.getFullYear() === y.getFullYear() && d.getMonth() === y.getMonth() && d.getDate() === y.getDate()) return 'Yesterday';
  return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
}

/** "1 item" / "3 items". */
export function itemsLabel(n: number): string {
  return n === 1 ? '1 item' : `${n} items`;
}

/** "482 913" already formatted by the engine; this only guards the UI against odd input. */
export function safeCode(sas: string | undefined): string {
  return typeof sas === 'string' && /^\d{3} \d{3}$/.test(sas) ? sas : '';
}
