// Test hook (spec §8): in test mode the host asks the webview what it renders and gets a structured description.
// It reads the REAL DOM (not the model), so it proves what a user would see: sections, people with their badges
// and dimming, banners with their buttons, staged items, errors. Phase 5 integration tests depend on this shape.

export interface ButtonDesc {
  label: string;
  act: string;
  enabled: boolean;
  primary: boolean;
}

export interface PeerDesc {
  id: string;
  name: string;
  /** "#a1f3" when names clash. */
  fingerprint: string;
  sub: string;
  badges: string[];
  dimmed: boolean;
  /** The main button (Send / cancel), if any. */
  button: ButtonDesc | null;
  /** data-xfer of the block under the row: preparing|connecting|confirm|waiting|sending|finishing|outcome|... */
  transfer: string | null;
  /** The text of that block. */
  transferText: string;
  /** Progress bar width as set through the CSSOM, e.g. "62%". */
  progressWidth: string | null;
  menuOpen: boolean;
}

export interface BannerDesc {
  /** request | connecting | confirm-code | warning | note | name-card | problem | info | key-pending | ... */
  kind: string;
  text: string;
  buttons: ButtonDesc[];
  id: string | null;
}

export interface RenderDescription {
  /** starting | name-card | problem | off | main */
  state: string;
  theme: string;
  visible: boolean;
  paused: boolean;
  /** A spinner is on screen. */
  spinner: boolean;
  /** Non-empty sections, in order. */
  sections: string[];
  me: { name: string; label: string; discoverable: boolean | null; editing: boolean } | null;
  nameCard: { inputValue: string; continueEnabled: boolean } | null;
  dropzone: { text: string } | null;
  peers: PeerDesc[];
  banners: BannerDesc[];
  buttons: ButtonDesc[];
  staged: { kind: string; items: Array<{ name: string; size: string }>; total: string; error: string | null; notes: string[]; canRemove: boolean } | null;
  recent: Array<{ id: string; title: string; meta: string; status: string; buttons: string[] }>;
  help: { open: boolean; text: string[]; ips: string[] } | null;
  /** Every visible error sentence. */
  errors: string[];
  warnings: Array<{ code: string; text: string }>;
  footnote: string;
  /** securitypolicyviolation events seen since load (must stay 0). */
  cspViolations: number;
  /** Setting element.style.* through the CSSOM works under the page's CSP (progress bars depend on it). */
  cssom: boolean;
}

const text = (el: Element | null | undefined): string => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

function buttonDesc(b: HTMLElement): ButtonDesc {
  return {
    label: b.getAttribute('aria-label') && !b.textContent?.trim() ? (b.getAttribute('aria-label') ?? '') : text(b),
    act: b.dataset.act ?? '',
    enabled: !b.hasAttribute('disabled'),
    primary: b.classList.contains('primary'),
  };
}

function buttonsIn(root: ParentNode): ButtonDesc[] {
  return Array.from(root.querySelectorAll<HTMLElement>('button[data-act]')).map(buttonDesc);
}

function themeOf(): string {
  const c = document.body.classList;
  if (c.contains('vscode-high-contrast-light')) return 'high-contrast-light';
  if (c.contains('vscode-high-contrast')) return 'high-contrast';
  if (c.contains('vscode-light')) return 'light';
  if (c.contains('vscode-dark')) return 'dark';
  return 'unknown';
}

/** Probe: a width set through the CSSOM must take effect even though inline style ATTRIBUTES are forbidden by the CSP. */
function cssomWorks(root: HTMLElement): boolean {
  const probe = document.createElement('div');
  probe.style.position = 'absolute';
  probe.style.visibility = 'hidden';
  probe.style.height = '1px';
  probe.style.width = '37px';
  root.appendChild(probe);
  const ok = Math.round(probe.getBoundingClientRect().width) === 37 && probe.getAttribute('style') !== null;
  probe.remove();
  return ok;
}

export function describe(root: HTMLElement, extra: { visible: boolean; cspViolations: number }): RenderDescription {
  const q = <T extends Element>(sel: string): T | null => root.querySelector<T>(sel);
  const qa = <T extends Element>(sel: string): T[] => Array.from(root.querySelectorAll<T>(sel));

  const sections = qa<HTMLElement>('[data-section]').filter((s) => s.childElementCount > 0).map((s) => s.dataset.section ?? '');
  const hasName = q('[data-banner="name-card"]') !== null;
  const screen = q<HTMLElement>('#scroller')?.dataset.screen ?? 'starting';
  const sw = q<HTMLElement>('[data-act="toggle-discoverable"]');
  const discoverable = sw ? sw.getAttribute('aria-checked') === 'true' : null;
  let state: string = screen;
  if (hasName) state = 'name-card';
  else if (screen === 'main' && discoverable === false) state = 'off';

  const meRow = q<HTMLElement>('[data-row="me"]');
  const me = meRow
    ? {
        name: text(meRow.querySelector('[data-me="name"]')) || (meRow.querySelector<HTMLInputElement>('input')?.value ?? ''),
        label: text(meRow.querySelector('[data-me="label"]')),
        discoverable,
        editing: meRow.querySelector('input') !== null,
      }
    : null;

  const nameInput = q<HTMLInputElement>('#namefield');
  const nameCard = nameInput ? { inputValue: nameInput.value, continueEnabled: !(q<HTMLButtonElement>('[data-act="name-continue"]')?.disabled ?? true) } : null;

  const dz = q<HTMLElement>('.drop');
  const peers: PeerDesc[] = qa<HTMLElement>('.row.peer').map((row) => {
    const id = row.dataset.peer ?? '';
    const main = row.querySelector<HTMLElement>('button[data-act="send"], button[data-act="cancel-transfer"]');
    // The block that follows the row (transfer state / outcome) belongs to this person until the next row.
    let next = row.nextElementSibling as HTMLElement | null;
    let block: HTMLElement | null = null;
    while (next && !next.classList.contains('sep') && !next.classList.contains('peer')) {
      if (next.dataset.xfer || next.querySelector('[data-xfer]')) {
        block = next.dataset.xfer ? next : next.querySelector<HTMLElement>('[data-xfer]');
        break;
      }
      next = next.nextElementSibling as HTMLElement | null;
    }
    const bar = block?.querySelector<HTMLElement>('i[data-bar]') ?? null;
    return {
      id,
      name: text(row.querySelector('[data-name]')),
      fingerprint: text(row.querySelector('.fp')),
      sub: text(row.querySelector('[data-sub]')),
      badges: Array.from(row.querySelectorAll('[data-badge]')).map((b) => text(b)),
      dimmed: row.dataset.stale === 'true',
      button: main ? buttonDesc(main) : null,
      transfer: block?.dataset.xfer ?? null,
      transferText: text(block),
      progressWidth: bar ? bar.style.width || null : null,
      menuOpen: row.querySelector('[data-act="peer-menu"]')?.getAttribute('aria-expanded') === 'true',
    };
  });

  const banners: BannerDesc[] = qa<HTMLElement>('[data-banner]').map((b) => ({
    kind: b.dataset.banner ?? '',
    text: text(b),
    buttons: buttonsIn(b),
    id: b.dataset.prompt ?? b.dataset.id ?? null,
  }));

  const stagedEl = q<HTMLElement>('[data-group="staged"]');
  const staged = stagedEl
    ? {
        kind: stagedEl.dataset.kind ?? '',
        items: Array.from(stagedEl.querySelectorAll<HTMLElement>('[data-staged]')).map((r) => ({ name: text(r.querySelector('[data-staged-name]')), size: text(r.querySelector('.s')) })),
        total: text(stagedEl.querySelector('[data-total]')),
        error: text(stagedEl.querySelector('[data-error]')) || null,
        notes: Array.from(stagedEl.querySelectorAll('[data-note]')).map((n) => text(n)),
        canRemove: stagedEl.querySelector('[data-act="remove-staged"]') !== null,
      }
    : null;

  const recent = qa<HTMLElement>('[data-history]').map((r) => ({
    id: r.dataset.history ?? '',
    title: text(r.querySelector('[data-hist-title]')),
    meta: text(r.querySelector('.s')),
    status: r.dataset.status ?? '',
    buttons: Array.from(r.querySelectorAll('button')).map((b) => b.getAttribute('aria-label') ?? text(b)),
  }));

  const helpBtn = q<HTMLElement>('[data-act="toggle-help"]');
  const helpBody = q<HTMLElement>('#helpbody');
  const help = helpBtn
    ? { open: helpBtn.getAttribute('aria-expanded') === 'true', text: Array.from(helpBody?.querySelectorAll('p.hint') ?? []).map((p) => text(p)), ips: Array.from(helpBody?.querySelectorAll('[data-ip]') ?? []).map((p) => text(p)) }
    : null;

  const errors = qa<HTMLElement>('[data-error], .alert.error, .xblock.error, .xblock.result[data-tone="error"]').map((e) => text(e)).filter(Boolean);
  const warnings = qa<HTMLElement>('.alert.warn[data-code]').map((w) => ({ code: w.dataset.code ?? '', text: text(w) }));

  return {
    state,
    theme: themeOf(),
    visible: extra.visible,
    paused: root.classList.contains('paused'),
    spinner: q('.spin') !== null,
    sections,
    me,
    nameCard,
    dropzone: dz ? { text: text(dz) } : null,
    peers,
    banners,
    buttons: buttonsIn(root),
    staged,
    recent,
    help,
    errors,
    warnings,
    footnote: text(q('[data-foot="discoverable"]')),
    cspViolations: extra.cspViolations,
    cssom: cssomWorks(root),
  };
}
