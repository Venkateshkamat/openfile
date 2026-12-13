// Generates media/icon.png (256x256) and media/activity.svg (24x24, monochrome).
// The icon is an Apple-style rounded square (superellipse) with a blue gradient and a white
// "share" glyph: an up-arrow rising out of an open tray. Pure Node, no dependencies:
//   node scripts/make-icon.js
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZE = 256;
const SS = 6; // supersampling per axis (anti-aliasing)

// Apple's icon shape is a continuous-curvature rounded square; a superellipse with n=5 is a close match.
const HALF = 126; // 2px margin
const EXPONENT = 5;

const BG_TOP = [0x64, 0xd2, 0xff]; // #64D2FF
const BG_BOTTOM = [0x0a, 0x84, 0xff]; // #0A84FF
const WHITE = [255, 255, 255];

const STROKE = 15;
const R = STROKE / 2;

// Glyph geometry in pixel coordinates. Each stroke is a polyline drawn with round caps and joins.
const TRAY = [
  [72, 124],
  [72, 176],
  [184, 176],
  [184, 124],
];
const SHAFT = [
  [128, 156],
  [128, 62],
];
const HEAD = [
  [92, 98],
  [128, 62],
  [164, 98],
];
const STROKES = [TRAY, SHAFT, HEAD];

const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const clamp01 = (v) => Math.max(0, Math.min(1, v));

function distToSegment(px, py, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : clamp01(((px - a[0]) * dx + (py - a[1]) * dy) / len2);
  return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy));
}

function distToGlyph(x, y) {
  let d = Infinity;
  for (const poly of STROKES) {
    for (let i = 0; i < poly.length - 1; i++) d = Math.min(d, distToSegment(x, y, poly[i], poly[i + 1]));
  }
  return d;
}

function insideShape(x, y) {
  const u = Math.abs(x - SIZE / 2) / HALF;
  const v = Math.abs(y - SIZE / 2) / HALF;
  return Math.pow(u, EXPONENT) + Math.pow(v, EXPONENT) <= 1;
}

/** RGBA of one sample point (x, y in pixel units). */
function sample(x, y) {
  if (!insideShape(x, y)) return [0, 0, 0, 0];
  // vertical blue gradient with a slight diagonal lean so it feels lit from the top left
  let c = mix(BG_TOP, BG_BOTTOM, clamp01((y + (x - SIZE / 2) * 0.12) / SIZE));
  // soft top highlight
  c = mix(c, WHITE, 0.16 * clamp01(1 - y / (SIZE * 0.55)));
  const d = distToGlyph(x, y);
  // soft drop shadow: the glyph shifted down, blurred
  const ds = distToGlyph(x, y - 5);
  c = mix(c, [0, 60, 160], 0.28 * clamp01(1 - (ds - R) / 9));
  if (d <= R) c = WHITE;
  return [c[0], c[1], c[2], 255];
}

const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE);
for (let y = 0; y < SIZE; y++) {
  raw[y * (SIZE * 4 + 1)] = 0; // filter: none
  for (let x = 0; x < SIZE; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const s = sample(x + (sx + 0.5) / SS, y + (sy + 0.5) / SS);
        r += s[0] * s[3];
        g += s[1] * s[3];
        b += s[2] * s[3];
        a += s[3];
      }
    }
    const o = y * (SIZE * 4 + 1) + 1 + x * 4;
    if (a > 0) {
      raw[o] = Math.round(r / a);
      raw[o + 1] = Math.round(g / a);
      raw[o + 2] = Math.round(b / a);
      raw[o + 3] = Math.round(a / (SS * SS));
    }
  }
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);

const mediaDir = path.resolve(__dirname, '..', 'media');
fs.mkdirSync(mediaDir, { recursive: true });
const iconOut = path.join(mediaDir, 'icon.png');
fs.writeFileSync(iconOut, png);
console.log(`wrote ${iconOut} (${png.length} bytes)`);

// Activity bar glyph: same tray + arrow, 24x24, drawn with currentColor so VS Code themes it.
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
  <path d="M5 13.5v4.75A1.75 1.75 0 0 0 6.75 20h10.5A1.75 1.75 0 0 0 19 18.25V13.5"/>
  <path d="M12 16V4"/>
  <path d="M7.75 8.25 12 4l4.25 4.25"/>
</svg>
`;
const svgOut = path.join(mediaDir, 'activity.svg');
fs.writeFileSync(svgOut, svg);
console.log(`wrote ${svgOut} (${svg.length} bytes)`);
