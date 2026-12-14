// WCAG AA (4.5:1 for normal text) for the colour pairs panel.css defines. The tokens are read from the stylesheet
// itself, so changing a colour there re-runs this check. Surfaces: the editor sidebar behind the webview and the glass
// cards composited over it (alpha blending, like the browser does; aurora blobs are not modelled, margins cover them).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'mocha';

const css = fs.readFileSync(path.resolve(__dirname, '../../../../src/webview/panel.css'), 'utf8');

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

const over = (top: Colour, bottom: RGB): RGB => [0, 1, 2].map((i) => top.rgb[i]! * top.a + bottom[i]! * (1 - top.a)) as RGB;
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

// Editor sidebar colours of the default themes (Dark Modern, Light Modern): what the glass is composited over.
const SIDEBAR = { dark: [0x18, 0x18, 0x18] as RGB, light: [0xf3, 0xf3, 0xf3] as RGB };

for (const theme of ['dark', 'light'] as const) {
  describe(`p4 contrast (${theme} tokens, WCAG AA)`, () => {
    const t = theme === 'dark' ? { ...tokens('body,\nbody.vscode-dark') } : { ...tokens('body.vscode-light') };
    const side = SIDEBAR[theme];
    const c = (name: string): Colour => parseColour(t[name] ?? assert.fail(`token ${name} is not defined for ${theme}`));
    const card = over(c('--glass'), side); // .glass cards (Me card, lists)
    const banner = over(c('--glass2'), side); // incoming-request banner, alerts
    const onCard = (name: string): RGB => over(c(name), card);
    const white: RGB = [255, 255, 255];

    const pairs: Array<[string, () => [RGB, RGB]]> = [
      ['body text on a card', () => [onCard('--fg'), card]],
      ['body text on the banner', () => [onCard('--fg'), banner]],
      ['secondary text on a card', () => [over(c('--fg2'), card), card]],
      ['secondary text on the banner', () => [over(c('--fg2'), banner), banner]],
      ['secondary text on a filled chip', () => [over(c('--fg2'), over(c('--fill2'), card)), over(c('--fill2'), card)]],
      ['accent text (links, "choose files…") on a card', () => [onCard('--accent-text'), card]],
      ['accent text on the tinted Send button / "New device" badge', () => [onCard('--accent-text'), over(c('--accent-t'), card)]],
      ['white label on the primary button / Yes / Accept', () => [white, onCard('--accent-fill')]],
      ['red text (errors, declined) on a card', () => [onCard('--red'), card]],
      ['red text on its tint (⚠ New identity, warning line)', () => [onCard('--red'), over(c('--red-t'), card)]],
      ['green text ("Sent") on a card', () => [onCard('--green'), card]],
      ['orange text on the warning tint', () => [onCard('--orange'), over(c('--orange-t'), banner)]],
    ];
    for (const [name, get] of pairs) {
      it(`${name} is at least 4.5:1`, () => {
        const [fg, bg] = get();
        const ratio = contrast(fg, bg);
        assert.ok(ratio >= 4.5, `${theme}: ${name} is ${ratio.toFixed(2)}:1`);
      });
    }
  });
}

describe('p4 contrast helper', () => {
  it('black on white is 21:1, equal colours 1:1', () => {
    assert.equal(Math.round(contrast([0, 0, 0], [255, 255, 255])), 21);
    assert.equal(contrast([9, 9, 9], [9, 9, 9]), 1);
  });
});
