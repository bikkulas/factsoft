// Draws the Foundry app icon and writes assets/icon.png (256 px) and
// assets/icon.ico (16–256 px). No dependencies and no image tools: the shape
// is rasterised here and the PNG/ICO containers are written by hand, so the
// icon can be regenerated anywhere with `node scripts/make-icon.mjs`.
//
// The picture: the factory glyph of the dashboard header (sawtooth roof,
// chimney, three doors) in white on a rounded square in the dashboard's
// accent colour (--accent in web/style.css).

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const ACCENT = [0x0b, 0x6b, 0x74];
const WHITE = [0xff, 0xff, 0xff];

// The glyph on the 24-unit grid of the header's SVG.
const FACTORY = [[3, 20], [3, 10], [8, 13], [8, 10], [13, 13], [13, 6], [16, 4], [19, 6], [19, 20]];
const DOORS = [6.1, 11.1, 16.1].map((x) => [x, 16.4, x + 1.8, 20]);   // x0, y0, x1, y1

function inPolygon(x, y, points) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i];
    const [xj, yj] = points[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Colour of the icon at a point of the unit square, or null outside the rounded square. */
function sample(u, v) {
  const radius = 0.21;
  const dx = Math.max(radius - u, 0, u - (1 - radius));
  const dy = Math.max(radius - v, 0, v - (1 - radius));
  if (dx * dx + dy * dy > radius * radius) return null;
  // The glyph's box (x 3..19, y 4..20) is centred with a margin.
  const scale = 16 / 0.60;
  const gx = 11 + (u - 0.5) * scale;
  const gy = 12 + (v - 0.5) * scale;
  if (!inPolygon(gx, gy, FACTORY)) return ACCENT;
  if (DOORS.some(([x0, y0, x1, y1]) => gx >= x0 && gx <= x1 && gy >= y0 && gy <= y1)) return ACCENT;
  return WHITE;
}

/** RGBA pixels of the icon at `size`, anti-aliased by supersampling. */
function render(size) {
  const n = size >= 128 ? 4 : 8;
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, hits = 0;
      for (let sy = 0; sy < n; sy++) {
        for (let sx = 0; sx < n; sx++) {
          const colour = sample((x + (sx + 0.5) / n) / size, (y + (sy + 0.5) / n) / size);
          if (!colour) continue;
          r += colour[0]; g += colour[1]; b += colour[2]; hits++;
        }
      }
      const at = (y * size + x) * 4;
      if (hits) {
        pixels[at] = Math.round(r / hits);
        pixels[at + 1] = Math.round(g / hits);
        pixels[at + 2] = Math.round(b / hits);
        pixels[at + 3] = Math.round((hits / (n * n)) * 255);
      }
    }
  }
  return pixels;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}

function png(size, pixels) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;    // bits per channel
  header[9] = 6;    // RGBA
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    pixels.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);   // filter byte 0 = none
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** An icon image in the classic format (32-bit BGRA bitmap, bottom-up, plus a 1-bit mask), for sizes below 256. */
function bitmap(size, pixels) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8);     // colour rows + mask rows
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(size * size * 4, 20);
  const colour = Buffer.alloc(size * size * 4);
  const maskStride = Math.ceil(size / 32) * 4;
  const mask = Buffer.alloc(maskStride * size);
  for (let y = 0; y < size; y++) {
    const row = size - 1 - y;
    for (let x = 0; x < size; x++) {
      const from = (y * size + x) * 4;
      const to = (row * size + x) * 4;
      colour[to] = pixels[from + 2];
      colour[to + 1] = pixels[from + 1];
      colour[to + 2] = pixels[from];
      colour[to + 3] = pixels[from + 3];
      if (pixels[from + 3] === 0) mask[row * maskStride + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return Buffer.concat([header, colour, mask]);
}

function ico(images) {
  const dir = Buffer.alloc(6 + images.length * 16);
  dir.writeUInt16LE(1, 2);                // type: icon
  dir.writeUInt16LE(images.length, 4);
  let offset = dir.length;
  images.forEach(({ size, data }, i) => {
    const at = 6 + i * 16;
    dir[at] = size >= 256 ? 0 : size;     // 0 means 256
    dir[at + 1] = size >= 256 ? 0 : size;
    dir.writeUInt16LE(1, at + 4);         // planes
    dir.writeUInt16LE(32, at + 6);        // bits per pixel
    dir.writeUInt32LE(data.length, at + 8);
    dir.writeUInt32LE(offset, at + 12);
    offset += data.length;
  });
  return Buffer.concat([dir, ...images.map((i) => i.data)]);
}

const assets = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets');
mkdirSync(assets, { recursive: true });
const big = png(256, render(256));
writeFileSync(join(assets, 'icon.png'), big);
writeFileSync(join(assets, 'icon.ico'), ico([
  ...[16, 24, 32, 48, 64, 128].map((size) => ({ size, data: bitmap(size, render(size)) })),
  { size: 256, data: big },
]));
process.stdout.write(`wrote ${join(assets, 'icon.png')} and ${join(assets, 'icon.ico')}\n`);
