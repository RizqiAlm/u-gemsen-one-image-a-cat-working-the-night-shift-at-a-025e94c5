// Manager on Duty — a very small cat runs the whole convenience
// store at 3 a.m., drawn entirely in code.
//
// The frozen moment: the night-shift cashier is a tiny orange cat
// standing on a wobbling stack of instant-noodle cups behind the
// counter, because that is the only way his paw reaches the
// scanner. He wears an oversized name tag that says MANAGER, holds
// a cold coffee, stares out with heavy half-lidded eyes, and is
// solemnly scanning the only purchase of the night: one fish,
// priced at 3.00. The wall clock says 3:00. The neon sign says
// OPEN. He has done this job for years and it shows.
//
// No image assets and no dependencies: a small signed-distance
// rasteriser renders the scene at 2x and box-downsamples to the
// 1024x1024 PNG the gate asks for, written to /output/entry.png
// (or $MAKEFUN_OUTPUT_DIR/entry.png for local verification).
// Output is deterministic: every run is byte-identical.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

const W = 1024;
const SS = 2; // supersampling factor for clean edges
const SW = W * SS;

type RGB = [number, number, number];
type Dist = (x: number, y: number) => number;
type Paint = RGB | ((x: number, y: number) => RGB);

interface Shape {
  d: Dist;
  paint: Paint;
  bbox: [number, number, number, number];
  alpha?: (x: number, y: number) => number;
}

const shapes: Shape[] = [];

function hex(s: string): RGB {
  return [
    parseInt(s.slice(1, 3), 16),
    parseInt(s.slice(3, 5), 16),
    parseInt(s.slice(5, 7), 16),
  ];
}

function mix(a: RGB, b: RGB, t: number): RGB {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

// Vertical two-stop gradient paint.
function vgrad(top: string, bottom: string, y0: number, y1: number): Paint {
  const a = hex(top);
  const b = hex(bottom);
  return (_x, y) => mix(a, b, clamp01((y - y0) / (y1 - y0)));
}

function add(
  d: Dist,
  paint: Paint | string,
  bbox: [number, number, number, number],
  alpha?: (x: number, y: number) => number,
): void {
  shapes.push({
    d,
    paint: typeof paint === 'string' ? hex(paint) : paint,
    bbox,
    alpha,
  });
}

// ---- signed-distance primitives (design space: 1024x1024) ----

function ellipseD(cx: number, cy: number, rx: number, ry: number): Dist {
  const m = Math.min(rx, ry);
  return (x, y) => {
    const dx = (x - cx) / rx;
    const dy = (y - cy) / ry;
    return (Math.sqrt(dx * dx + dy * dy) - 1) * m;
  };
}

function ellipse(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  paint: Paint | string,
  alpha?: (x: number, y: number) => number,
): void {
  add(ellipseD(cx, cy, rx, ry), paint, [cx - rx - 2, cy - ry - 2, cx + rx + 2, cy + ry + 2], alpha);
}

function circle(
  cx: number,
  cy: number,
  r: number,
  paint: Paint | string,
  alpha?: (x: number, y: number) => number,
): void {
  ellipse(cx, cy, r, r, paint, alpha);
}

// Soft radial glow: an ellipse whose alpha fades to zero at the rim.
function glow(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  color: string,
  strength: number,
): void {
  ellipse(cx, cy, rx, ry, color, (x, y) => {
    const dx = (x - cx) / rx;
    const dy = (y - cy) / ry;
    const k = Math.sqrt(dx * dx + dy * dy);
    return strength * clamp01(1 - k) * clamp01(1 - k);
  });
}

function rrectD(cx: number, cy: number, hw: number, hh: number, r: number): Dist {
  return (x, y) => {
    const qx = Math.abs(x - cx) - (hw - r);
    const qy = Math.abs(y - cy) - (hh - r);
    const ax = Math.max(qx, 0);
    const ay = Math.max(qy, 0);
    return Math.sqrt(ax * ax + ay * ay) + Math.min(Math.max(qx, qy), 0) - r;
  };
}

function rrect(
  cx: number,
  cy: number,
  hw: number,
  hh: number,
  r: number,
  paint: Paint | string,
  alpha?: (x: number, y: number) => number,
): void {
  add(rrectD(cx, cy, hw, hh, r), paint, [cx - hw - 2, cy - hh - 2, cx + hw + 2, cy + hh + 2], alpha);
}

function capsuleD(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  r: number,
): Dist {
  const vx = x2 - x1;
  const vy = y2 - y1;
  const len2 = vx * vx + vy * vy;
  return (x, y) => {
    const t = clamp01(((x - x1) * vx + (y - y1) * vy) / len2);
    const dx = x - (x1 + vx * t);
    const dy = y - (y1 + vy * t);
    return Math.sqrt(dx * dx + dy * dy) - r;
  };
}

function capsule(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  r: number,
  paint: Paint | string,
  alpha?: (x: number, y: number) => number,
): void {
  add(
    capsuleD(x1, y1, x2, y2, r),
    paint,
    [
      Math.min(x1, x2) - r - 2,
      Math.min(y1, y2) - r - 2,
      Math.max(x1, x2) + r + 2,
      Math.max(y1, y2) + r + 2,
    ],
    alpha,
  );
}

type Pt = [number, number];

function polyD(pts: Pt[]): Dist {
  return (x, y) => {
    let d = Infinity;
    let sign = 1;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i];
      const [xj, yj] = pts[j];
      const ex = xj - xi;
      const ey = yj - yi;
      const wx = x - xi;
      const wy = y - yi;
      const t = clamp01((wx * ex + wy * ey) / (ex * ex + ey * ey));
      const dx = wx - ex * t;
      const dy = wy - ey * t;
      d = Math.min(d, dx * dx + dy * dy);
      const crosses =
        yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
      if (crosses) sign = -sign;
    }
    return sign * Math.sqrt(d);
  };
}

function poly(pts: Pt[], paint: Paint | string): void {
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  add(polyD(pts), paint, [
    Math.min(...xs) - 2,
    Math.min(...ys) - 2,
    Math.max(...xs) + 2,
    Math.max(...ys) + 2,
  ]);
}

// Outline ring around any distance field.
function ring(
  base: Dist,
  width: number,
  paint: Paint | string,
  bbox: [number, number, number, number],
): void {
  add((x, y) => Math.abs(base(x, y)) - width / 2, paint, bbox);
}

// ---- tiny 5x7 bitmap font for the few words in the scene ----

const GLYPHS: Record<string, string[]> = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
};

// Draws text centred on (cx, cy); scale is the size of one font cell.
function text(
  str: string,
  cx: number,
  cy: number,
  scale: number,
  color: string,
): void {
  const w = str.length * 6 * scale - scale;
  const h = 7 * scale;
  const x0 = cx - w / 2;
  const y0 = cy - h / 2;
  const d: Dist = (x, y) => {
    const col = Math.floor((x - x0) / scale);
    const row = Math.floor((y - y0) / scale);
    if (row < 0 || row > 6 || col < 0) return 4;
    const ci = Math.floor(col / 6);
    if (ci >= str.length) return 4;
    const glyph = GLYPHS[str[ci]];
    if (!glyph) return 4;
    const gx = col % 6;
    if (gx > 4) return 4;
    return glyph[row][gx] === '1' ? -4 : 4;
  };
  add(d, color, [x0 - 2, y0 - 2, x0 + w + 2, y0 + h + 2]);
}

// ---- palette ----

const INK = '#2a1c14'; // warm near-black for outlines and features
const FUR = '#f08c2e'; // orange tabby
const FUR_DARK = '#c96a1b';
const CREAM = '#fdf3e0';
const TEAL = '#0e7c86'; // uniform vest
const TEAL_DARK = '#0a5a63';
const COUNTER = '#0d4f57';
const AMBER = '#f2a03d';

// Deterministic little random source for shelf stock variation.
let seed = 20261222;
function rnd(): number {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
}

// ---- background: night wall, fluorescent light, stocked shelves ----

rrect(512, 512, 512, 512, 0, vgrad('#26305c', '#141a36', 0, 1024));

// faint stars of dust in the dark corners
for (let i = 0; i < 40; i++) {
  const sx = rnd() * 1024;
  const sy = rnd() * 300;
  circle(sx, sy, 2 + rnd() * 2, '#aebdf0', () => 0.25);
}

// fluorescent fixture and its pool of light
glow(512, 190, 620, 300, '#ffe9b8', 0.16);
rrect(512, 46, 310, 18, 9, '#39415f');
rrect(512, 52, 288, 10, 5, '#fff6d8');
capsule(300, 30, 300, 0, 4, '#39415f');
capsule(724, 30, 724, 0, 4, '#39415f');

// two shelves of snacks behind the counter
const PACKETS = [
  '#e4572e', '#f2a03d', '#f7d154', '#7fb069',
  '#4ea5d9', '#ef6f9c', '#9b5de5', '#00b4a2',
];
function shelf(boardY: number): void {
  let x = 26;
  while (x < 960) {
    const w = 58 + rnd() * 30;
    const h = 92 + rnd() * 34;
    const color = PACKETS[Math.floor(rnd() * PACKETS.length)];
    const cx = x + w / 2;
    const cy = boardY - h / 2;
    rrect(cx, cy, w / 2, h / 2, 7, color);
    rrect(cx, boardY - h + 8, w / 2 - 3, 7, 3, '#000000', () => 0.18);
    circle(cx, cy + 4, Math.min(w, h) * 0.24, CREAM, () => 0.92);
    rrect(cx, boardY - 16, w / 2 - 8, 5, 2, '#000000', () => 0.22);
    x += w + 12 + rnd() * 14;
  }
  rrect(512, boardY + 9, 512, 10, 4, '#333d6b');
  rrect(512, boardY + 2, 512, 3, 1, '#4a5896');
}
shelf(262);
shelf(388);

// hanging neon OPEN sign, top left
glow(150, 168, 190, 110, '#ff5d8f', 0.35);
capsule(84, 122, 84, 60, 3, '#39415f');
capsule(216, 122, 216, 60, 3, '#39415f');
rrect(150, 168, 96, 48, 14, '#131936');
ring(rrectD(150, 168, 96, 48, 14), 5, '#ff5d8f', [48, 114, 252, 222]);
text('OPEN', 150, 168, 7.5, '#ff8fb3');

// wall clock: exactly 3:00, top right
circle(884, 162, 80, '#0a5a63');
circle(884, 162, 68, CREAM);
capsule(884, 104, 884, 118, 5, INK);
capsule(942, 162, 928, 162, 5, INK);
capsule(884, 220, 884, 206, 5, INK);
capsule(826, 162, 840, 162, 5, INK);
capsule(884, 162, 884, 112, 6, INK); // minute hand straight up
capsule(884, 162, 928, 162, 8, '#c0392b'); // hour hand on the 3
circle(884, 162, 8, INK);

// ---- counter ----

rrect(512, 884, 512, 144, 0, vgrad('#10616c', '#093d44', 740, 1024));
rrect(512, 782, 512, 9, 0, AMBER);
rrect(512, 716, 512, 24, 8, '#f4ead8'); // countertop
rrect(512, 696, 512, 5, 2, '#fffaf0');

// paw-print logo on the counter front
ellipse(148, 918, 40, 30, CREAM, () => 0.9);
circle(102, 878, 15, CREAM, () => 0.9);
circle(134, 864, 16, CREAM, () => 0.9);
circle(166, 864, 16, CREAM, () => 0.9);
circle(196, 878, 15, CREAM, () => 0.9);
text('OPEN 24H', 700, 905, 11, CREAM);

// soft shadows where things meet the countertop
ellipse(420, 700, 170, 15, '#3a2c1c', () => 0.28);
ellipse(852, 702, 130, 13, '#3a2c1c', () => 0.28);
ellipse(656, 702, 90, 11, '#3a2c1c', () => 0.28);

// ---- the wobbling stack of instant-noodle cups he stands on ----

function noodleCup(cx: number, topY: number, label: string): void {
  // tapered cup body, lid, label band
  poly(
    [
      [cx - 74, topY],
      [cx + 74, topY],
      [cx + 58, topY + 46],
      [cx - 58, topY + 46],
    ],
    '#f7f1e3',
  );
  poly(
    [
      [cx - 68, topY + 14],
      [cx + 68, topY + 14],
      [cx + 63, topY + 34],
      [cx - 63, topY + 34],
    ],
    label,
  );
  rrect(cx, topY + 2, 78, 8, 4, '#e8dcc4');
  circle(cx, topY + 24, 11, CREAM, () => 0.95);
}
noodleCup(414, 648, '#c0392b');
noodleCup(428, 602, '#e67e22');
noodleCup(418, 556, '#c0392b');

// ---- the manager himself ----

// tail curling up on his left, cream tip, tabby bands
capsule(338, 548, 262, 596, 21, FUR);
capsule(262, 596, 218, 516, 20, FUR);
capsule(218, 516, 234, 440, 19, FUR);
circle(236, 432, 20, CREAM);
capsule(206, 492, 240, 478, 9, FUR_DARK);
capsule(228, 566, 262, 548, 9, FUR_DARK);

// body in a teal uniform vest over a cream shirt
ellipse(420, 478, 104, 96, FUR);
ellipse(420, 492, 96, 86, TEAL);
poly(
  [
    [386, 420],
    [454, 420],
    [420, 500],
  ],
  CREAM,
);
capsule(386, 420, 420, 500, 7, TEAL_DARK);
capsule(454, 420, 420, 500, 7, TEAL_DARK);
circle(420, 528, 6, '#083f45');
circle(420, 552, 6, '#083f45');

// feet planted on the top cup lid, cream socks, toes out
ellipse(344, 568, 38, 18, FUR);
ellipse(496, 568, 38, 18, FUR);
ellipse(322, 570, 15, 11, CREAM);
ellipse(518, 570, 15, 11, CREAM);

// his right arm, stretched to its absolute limit toward the scanner
capsule(506, 472, 606, 598, 26, FUR);
capsule(506, 472, 540, 504, 31, TEAL); // sleeve cuff
capsule(548, 516, 570, 538, 8, FUR_DARK); // tabby band on the stretch

// the oversized name tag: MANAGER
rrect(462, 500, 80, 25, 8, '#ffffff');
ring(rrectD(462, 500, 80, 25, 8), 4, TEAL_DARK, [378, 471, 546, 529]);
circle(396, 500, 5, AMBER);
text('MANAGER', 470, 501, 3.4, TEAL_DARK);

// left paw cradles a cold coffee against his belly
capsule(336, 478, 330, 556, 27, FUR);
capsule(336, 478, 334, 506, 31, TEAL);
rrect(330, 592, 27, 34, 6, '#ffffff');
rrect(330, 566, 30, 8, 4, '#d8cfc0');
rrect(330, 598, 27, 15, 4, '#b07a45');
circle(318, 580, 25, FUR);
capsule(304, 566, 304, 592, 4, FUR_DARK);
capsule(320, 564, 320, 594, 4, FUR_DARK);

// head: big, round, unimpressed
poly(
  [
    [314, 272],
    [348, 164],
    [412, 238],
  ],
  FUR,
);
poly(
  [
    [526, 272],
    [492, 164],
    [428, 238],
  ],
  FUR,
);
poly(
  [
    [332, 252],
    [352, 192],
    [390, 236],
  ],
  '#f6a8b8',
);
poly(
  [
    [508, 252],
    [488, 192],
    [450, 236],
  ],
  '#f6a8b8',
);
ellipse(420, 348, 140, 124, FUR);
// forehead and cheek tabby stripes
capsule(382, 238, 382, 272, 8, FUR_DARK);
capsule(420, 232, 420, 268, 8, FUR_DARK);
capsule(458, 238, 458, 272, 8, FUR_DARK);
capsule(288, 372, 322, 380, 7, FUR_DARK);
capsule(552, 372, 518, 380, 7, FUR_DARK);
// cream muzzle, pink nose, flat deadpan mouth
ellipse(420, 414, 64, 42, CREAM);
poly(
  [
    [403, 392],
    [437, 392],
    [420, 409],
  ],
  '#d94f70',
);
capsule(420, 409, 420, 424, 4, INK);
capsule(394, 430, 420, 424, 5, INK);
capsule(446, 430, 420, 424, 5, INK);
// whiskers
for (const s of [-1, 1]) {
  capsule(420 + s * 44, 406, 420 + s * 128, 392, 3, CREAM, () => 0.85);
  capsule(420 + s * 46, 420, 420 + s * 132, 420, 3, CREAM, () => 0.85);
  capsule(420 + s * 44, 434, 420 + s * 124, 448, 3, CREAM, () => 0.85);
}
// heavy half-lidded eyes, pupils slid sideways toward the fish
for (const ex of [360, 480]) {
  ellipse(ex, 350, 36, 32, '#ffffff');
  circle(ex + 13, 356, 16, '#d98a2b');
  ellipse(ex + 15, 356, 6, 12, INK);
  circle(ex + 9, 348, 4, '#ffffff');
  ellipse(ex, 326, 38, 30, FUR); // the lid, covering the top half
  capsule(ex - 36, 352, ex + 36, 352, 5, INK); // straight lid line
  capsule(ex - 34, 302, ex + 34, 310, 7, FUR_DARK); // tired brow
}

// ---- scanner, the fish, and the long stretch to reach it ----

// scanner bed on the counter
rrect(656, 676, 66, 24, 8, '#39415f');
rrect(656, 656, 58, 10, 5, '#5c1220');
rrect(656, 656, 44, 4, 2, '#ff3040');

// the only purchase of the night: one fish, barcode tag attached
poly(
  [
    [706, 602],
    [748, 570],
    [748, 634],
  ],
  '#7fa8c4',
);
ellipse(656, 602, 62, 32, '#a8c6d8');
ellipse(656, 614, 52, 20, '#cfe3ee');
poly(
  [
    [642, 576],
    [670, 552],
    [682, 578],
  ],
  '#7fa8c4',
);
circle(634, 588, 6, INK);
capsule(638, 580, 630, 620, 4, '#7fa8c4'); // gill line
rrect(676, 630, 24, 15, 3, '#ffffff'); // barcode tag
for (let i = 0; i < 5; i++) {
  rrect(662 + i * 7, 630, i % 2 === 0 ? 2 : 1, 10, 0, INK);
}

// paw gripping the fish over the glass, laser lines fanning up
glow(656, 640, 90, 44, '#ff3040', 0.4);
capsule(626, 652, 644, 624, 3, '#ff5a68');
capsule(656, 652, 656, 622, 3, '#ff5a68');
capsule(686, 652, 670, 624, 3, '#ff5a68');
circle(604, 604, 29, FUR);
capsule(588, 588, 588, 616, 4, FUR_DARK);
capsule(606, 586, 606, 618, 4, FUR_DARK);

// ---- till with the total: 3.00, same as the hour ----

rrect(950, 566, 17, 74, 4, '#ffffff'); // receipt paper curling out
for (let i = 0; i < 5; i++) {
  rrect(950, 522 + i * 18, 10, 3, 1, '#b9c0cc');
}
rrect(852, 552, 92, 66, 12, '#232a47');
rrect(852, 552, 78, 52, 8, '#10331f');
text('3.00', 852, 554, 6, '#57ff8a');
rrect(852, 646, 108, 54, 10, '#2b3350');
for (let row = 0; row < 3; row++) {
  for (let col = 0; col < 5; col++) {
    rrect(786 + col * 33, 624 + row * 24, 12, 8, 3, '#454f78');
  }
}
circle(934, 676, 13, '#57ff8a');

// ---- render: paint every shape in order at 2x, then downsample ----

function render(): Uint8Array {
  const buf = new Float32Array(SW * SW * 3);
  for (const shape of shapes) {
    const [bx0, by0, bx1, by1] = shape.bbox;
    const sx0 = Math.max(0, Math.floor(bx0 * SS));
    const sy0 = Math.max(0, Math.floor(by0 * SS));
    const sx1 = Math.min(SW - 1, Math.ceil(bx1 * SS));
    const sy1 = Math.min(SW - 1, Math.ceil(by1 * SS));
    for (let sy = sy0; sy <= sy1; sy++) {
      const y = (sy + 0.5) / SS;
      for (let sx = sx0; sx <= sx1; sx++) {
        const x = (sx + 0.5) / SS;
        const d = shape.d(x, y) * SS;
        let a = clamp01(0.5 - d);
        if (a <= 0) continue;
        if (shape.alpha) a *= shape.alpha(x, y);
        if (a <= 0) continue;
        const c =
          typeof shape.paint === 'function'
            ? shape.paint(x, y)
            : shape.paint;
        const i = (sy * SW + sx) * 3;
        buf[i] = buf[i] * (1 - a) + c[0] * a;
        buf[i + 1] = buf[i + 1] * (1 - a) + c[1] * a;
        buf[i + 2] = buf[i + 2] * (1 - a) + c[2] * a;
      }
    }
  }
  const out = new Uint8Array(W * W * 3);
  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      for (let ch = 0; ch < 3; ch++) {
        let sum = 0;
        for (let dy = 0; dy < SS; dy++) {
          for (let dx = 0; dx < SS; dx++) {
            sum += buf[((y * SS + dy) * SW + x * SS + dx) * 3 + ch];
          }
        }
        out[(y * W + x) * 3 + ch] = Math.round(sum / (SS * SS));
      }
    }
  }
  return out;
}

// ---- minimal PNG encoder (8-bit RGB, no filter, zlib deflate) ----

const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function encodePng(pixels: Uint8Array): Uint8Array {
  const raw = new Uint8Array(W * (1 + W * 3));
  for (let y = 0; y < W; y++) {
    raw[y * (1 + W * 3)] = 0; // filter: none
    raw.set(pixels.subarray(y * W * 3, (y + 1) * W * 3), y * (1 + W * 3) + 1);
  }
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, W);
  view.setUint32(4, W);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: RGB
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', new Uint8Array(0)),
  ];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const png = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    png.set(p, off);
    off += p.length;
  }
  return png;
}

const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'entry.png'), encodePng(render()));
