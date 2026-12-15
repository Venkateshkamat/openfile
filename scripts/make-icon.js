// Generates media/icon.png (256x256) and media/activity.svg (24x24, monochrome).
// The icon ("R1") is a near-black rounded square (superellipse) with a faint red dot grid and two devices
// joined by a dotted red arc with an arrowhead. Pure Node, no dependencies, supersampled rasterizer:
//   node scripts/make-icon.js
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZE = 256;
const SS = 6; // supersampling per axis (anti-aliasing)
const K = SIZE / 100; // design space (100 x 100) -> pixels

// The tile is a continuous-curvature rounded square; a superellipse with n=5 is a close match.
const HALF = 126; // 2px margin
const EXPONENT = 5;

// "R1": a near-black tile with a faint red dot grid; two devices joined by a dotted arc with an arrowhead.
const TILE = [0x0b, 0x0b, 0x0c]; // #0B0B0C
const GRID = [0x5a, 0x1a, 0x18]; // #5A1A18
const RED = [0xff, 0x45, 0x3a]; // #FF453A

// Everything below is in design units (100 x 100).
const GRID_STEP = 10;
const GRID_OFFSET = 5;
const GRID_R = 1;
const STROKE = 4;
const HW = STROKE / 2;
const LEFT = { x: 28, y: 64, r: 8 }; // hollow device
const RIGHT = { x: 72, y: 64, r: 8 }; // filled device
const ARC = { p0: [33, 54], c: [50, 24], p1: [67, 54], dash: 2, gap: 7 };
const HEAD = [
  [59, 50],
  [67, 54],
  [68, 45],
];

const clamp01 = (v) => Math.max(0, Math.min(1, v));

function distToSegment(px, py, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : clamp01(((px - a[0]) * dx + (py - a[1]) * dy) / len2);
  return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy));
}

function distToPolyline(x, y, poly) {
  let d = Infinity;
  for (let i = 0; i < poly.length - 1; i++) d = Math.min(d, distToSegment(x, y, poly[i], poly[i + 1]));
  return d;
}

// The dashed arc: flatten the quadratic curve, then cut the flattened path into dashes by arc length
// (SVG semantics: a dash of length `dash`, then a gap of `gap`, starting at the first point; round caps add HW at each end).
function quad(t) {
  const u = 1 - t;
  return [
    u * u * ARC.p0[0] + 2 * u * t * ARC.c[0] + t * t * ARC.p1[0],
    u * u * ARC.p0[1] + 2 * u * t * ARC.c[1] + t * t * ARC.p1[1],
  ];
}
function dashedArc() {
  const N = 600;
  const pts = [];
  for (let i = 0; i <= N; i++) pts.push(quad(i / N));
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const total = cum[cum.length - 1];
  const dashes = [];
  for (let s = 0; s < total; s += ARC.dash + ARC.gap) {
    const e = Math.min(s + ARC.dash, total);
    const poly = [];
    for (let i = 0; i < pts.length; i++) if (cum[i] >= s && cum[i] <= e) poly.push(pts[i]);
    if (poly.length < 2) {
      // a dash shorter than one flattening step: a dot
      const i = cum.findIndex((c) => c >= s);
      poly.push(pts[i], pts[i]);
    }
    dashes.push(poly);
  }
  return dashes;
}
const DASHES = dashedArc();

function insideShape(x, y) {
  const u = Math.abs(x - SIZE / 2) / HALF;
  const v = Math.abs(y - SIZE / 2) / HALF;
  return Math.pow(u, EXPONENT) + Math.pow(v, EXPONENT) <= 1;
}

function inGridDot(dx, dy) {
  // nearest grid centre: offset + k * step
  const cx = GRID_OFFSET + Math.round((dx - GRID_OFFSET) / GRID_STEP) * GRID_STEP;
  const cy = GRID_OFFSET + Math.round((dy - GRID_OFFSET) / GRID_STEP) * GRID_STEP;
  return Math.hypot(dx - cx, dy - cy) <= GRID_R;
}

function inRed(dx, dy) {
  if (Math.abs(Math.hypot(dx - LEFT.x, dy - LEFT.y) - LEFT.r) <= HW) return true; // hollow circle, stroke 4
  if (Math.hypot(dx - RIGHT.x, dy - RIGHT.y) <= RIGHT.r) return true; // filled circle
  for (const d of DASHES) if (distToPolyline(dx, dy, d) <= HW) return true;
  return distToPolyline(dx, dy, HEAD) <= HW;
}

/** RGBA of one sample point (x, y in pixel units). */
function sample(x, y) {
  if (!insideShape(x, y)) return [0, 0, 0, 0];
  const dx = x / K;
  const dy = y / K;
  let c = TILE;
  if (inGridDot(dx, dy)) c = GRID;
  if (inRed(dx, dy)) c = RED;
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

// Activity bar glyph: the same two devices and dotted arc, 24x24, drawn with currentColor so VS Code themes it. Balanced in the
// box (the drawing spans y 5.7 to 18.5, centred on 12) and with the arrowhead clear of the filled device.
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
  <circle cx="6.5" cy="15.5" r="2.2"/>
  <circle cx="17.5" cy="15.5" r="2.2" fill="currentColor"/>
  <path d="M8 10.5Q12 2.5 16 10.5" stroke-dasharray="0.6 2.4"/>
  <path d="M13.8 9.4l2.2 1.1.3-2.4"/>
</svg>
`;
const svgOut = path.join(mediaDir, 'activity.svg');
fs.writeFileSync(svgOut, svg);
console.log(`wrote ${svgOut} (${svg.length} bytes)`);
