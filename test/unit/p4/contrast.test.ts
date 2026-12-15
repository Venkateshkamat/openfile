// WCAG AA (4.5:1 for normal text) for the colour pairs panel.css defines. The tokens are read from the stylesheet
// itself, so changing a colour there re-runs this check. Every surface is opaque (the panel paints its own background), so
// no compositing over the editor is modelled. High contrast takes its colours from the editor's theme variables.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'mocha';

// Normalised to LF: the rule lookup below matches multi-line selectors, and a CRLF checkout (Windows, core.autocrlf) has \r\n.
const css = fs.readFileSync(path.resolve(__dirname, '../../../../src/webview/panel.css'), 'utf8').replace(/\r\n/g, '\n');

type RGB = [number, number, number];
interface Colour {
  rgb: RGB;
  a: number;
}

function parseColour(v: string): Colour {
  v = v.trim();
  let m = /^#([0-9a-f]{6})$/i.exec(v);
  if (m) return { rgb: [0, 2, 4].map((i) => parseInt(m![1]!.slice(i, i + 2), 16)) as RGB, a: 1 };
  m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+))?\s*\)$/.exec(v) as RegExpExecArray | null;
  if (m) return { rgb: [Number(m[1]), Number(m[2]), Number(m[3])], a: m[4] === undefined ? 1 : Number(m[4]) };
  throw new Error(`cannot parse colour ${v}`);
}

const channel = (v: number): number => {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const luminance = (c: RGB): number => 0.2126 * channel(c[0]) + 0.7152 * channel(c[1]) + 0.0722 * channel(c[2]);
export function contrast(a: RGB, b: RGB): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** The custom properties declared in the first rule whose selector starts with `selector`. */
function tokens(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  assert.ok(start >= 0, `rule ${selector}`);
  const block = css.slice(css.indexOf('{', start) + 1, css.indexOf('\n}', start));
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/(--[\w-]+):\s*([^;]+);/g)) out[m[1]!] = m[2]!.trim();
  return out;
}

for (const theme of ['dark', 'light'] as const) {
  describe(`p4 contrast (${theme} tokens, WCAG AA)`, () => {
    const t = theme === 'dark' ? { ...tokens('body,\nbody.vscode-dark') } : { ...tokens('body.vscode-light') };
    // Tokens may alias another token (--edge: var(--ink)); resolve one level at a time.
    const value = (name: string): string => {
      let v = t[name] ?? assert.fail(`token ${name} is not defined for ${theme}`);
      for (let i = 0; i < 4; i++) {
        const m = /^var\((--[\w-]+)\)$/.exec(v);
        if (!m) break;
        v = t[m[1]!] ?? assert.fail(`token ${m[1]} is not defined for ${theme}`);
      }
      return v;
    };
    const c = (name: string): RGB => {
      const col = parseColour(value(name));
      assert.equal(col.a, 1, `${name} must be opaque`);
      return col.rgb;
    };
    const bg = c('--bg');
    const card = c('--card');

    const pairs: Array<[string, () => [RGB, RGB]]> = [
      ['body text on the panel background', () => [c('--fg'), bg]],
      ['body text on a card', () => [c('--fg'), card]],
      ['secondary text on the panel background', () => [c('--fg2'), bg]],
      ['secondary text on a card', () => [c('--fg2'), card]],
      ['red ink (SEND, badges, links, status, errors) on the panel background', () => [c('--ink'), bg]],
      ['red ink on a card', () => [c('--ink'), card]],
      ['button text on the primary button (Accept, Yes, Continue)', () => [c('--btn-fg'), c('--btn-bg')]],
    ];
    for (const [name, get] of pairs) {
      it(`${name} is at least 4.5:1`, () => {
        const [fg, back] = get();
        const ratio = contrast(fg, back);
        assert.ok(ratio >= 4.5, `${theme}: ${name} is ${ratio.toFixed(2)}:1`);
      });
    }

    it('every surface and ink token is opaque (no alpha anywhere in the palette)', () => {
      for (const [name, v] of Object.entries(t)) if (!v.startsWith('var(') && name !== '--focus') assert.equal(parseColour(v).a, 1, `${theme} ${name}`);
    });

    it('the palette is the approved one', () => {
      const approved =
        theme === 'dark'
          ? { '--bg': '#0b0b0c', '--card': '#121214', '--fg': '#ededed', '--fg2': '#8a8a8e', '--ink': '#ff453a', '--rule': '#7a2420', '--grid': '#2a1415' }
          : { '--bg': '#ffffff', '--card': '#ffffff', '--fg': '#161616', '--fg2': '#6e6e73', '--ink': '#d70015', '--rule': '#f2b8b5', '--grid': '#f1d9d7' };
      for (const [name, v] of Object.entries(approved)) assert.equal(t[name]?.toLowerCase(), v, `${theme} ${name}`);
    });
  });
}

describe('p4 contrast helper', () => {
  it('black on white is 21:1, equal colours 1:1', () => {
    assert.equal(Math.round(contrast([0, 0, 0], [255, 255, 255])), 21);
    assert.equal(contrast([9, 9, 9], [9, 9, 9]), 1);
  });
});
