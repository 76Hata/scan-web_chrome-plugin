/**
 * Scan Web アイコン生成
 * 構図: 背景余白あり → 中央にページ → 外側にキャプチャ枠
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const sizes = [16, 32, 48, 96, 128];
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const iconDir = join(root, 'public', 'icon');

const NAVY = { r: 15, g: 23, b: 42, a: 255 };
const TEAL = { r: 13, g: 148, b: 136, a: 255 };
const WHITE = { r: 255, g: 255, b: 255, a: 255 };
const GRAY = { r: 148, g: 163, b: 184, a: 255 };
const HEADER = { r: 226, g: 232, b: 240, a: 255 };
const DOT = { r: 71, g: 85, b: 105, a: 255 };

mkdirSync(iconDir, { recursive: true });

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeBuffer = Buffer.from(type);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])));
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function encodePng(width, height, rgba) {
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const src = (y * width + x) * 4;
      const dst = row + 1 + x * 4;
      raw[dst] = rgba[src];
      raw[dst + 1] = rgba[src + 1];
      raw[dst + 2] = rgba[src + 2];
      raw[dst + 3] = rgba[src + 3];
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function setPixel(rgba, size, x, y, color) {
  if (x < 0 || y < 0 || x >= size || y >= size) {
    return;
  }
  const i = (y * size + x) * 4;
  rgba[i] = color.r;
  rgba[i + 1] = color.g;
  rgba[i + 2] = color.b;
  rgba[i + 3] = color.a;
}

function fillRect(rgba, size, x0, y0, w, h, color) {
  const xs = Math.max(0, Math.round(x0));
  const ys = Math.max(0, Math.round(y0));
  const x1 = Math.min(size, Math.round(x0 + w));
  const y1 = Math.min(size, Math.round(y0 + h));
  for (let y = ys; y < y1; y += 1) {
    for (let x = xs; x < x1; x += 1) {
      setPixel(rgba, size, x, y, color);
    }
  }
}

/**
 * 外側余白: 約18%（16pxなら3px）
 * ページは中央寄り、キャプチャ枠は余白側に出す
 */
function layoutFor(size) {
  const outer = size <= 16 ? 1 : size <= 32 ? 2 : Math.max(3, Math.round(size * 0.06));
  const pageInset = size <= 16 ? 3 : size <= 32 ? 5 : Math.max(6, Math.round(size * 0.16));
  return { outer, pageInset };
}

function drawIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const { outer, pageInset } = layoutFor(size);

  fillRect(rgba, size, 0, 0, size, size, NAVY);

  // キャプチャ枠（キャンバス寄り・ページの外側）
  const arm = size <= 16 ? 4 : Math.max(6, Math.round(size * 0.22));
  const thick = size <= 16 ? 2 : Math.max(2, Math.round(size * 0.07));
  const fx = outer;
  const fy = outer;
  const fw = size - outer * 2;
  const fh = size - outer * 2;

  fillRect(rgba, size, fx, fy, arm, thick, TEAL);
  fillRect(rgba, size, fx, fy, thick, arm, TEAL);
  fillRect(rgba, size, fx + fw - arm, fy, arm, thick, TEAL);
  fillRect(rgba, size, fx + fw - thick, fy, thick, arm, TEAL);
  fillRect(rgba, size, fx, fy + fh - thick, arm, thick, TEAL);
  fillRect(rgba, size, fx, fy + fh - arm, thick, arm, TEAL);
  fillRect(rgba, size, fx + fw - arm, fy + fh - thick, arm, thick, TEAL);
  fillRect(rgba, size, fx + fw - thick, fy + fh - arm, thick, arm, TEAL);

  // ページ
  const pageX = pageInset;
  const pageY = pageInset;
  const pageW = size - pageInset * 2;
  const pageH = size - pageInset * 2;
  fillRect(rgba, size, pageX, pageY, pageW, pageH, WHITE);

  // ヘッダー
  const headerH = Math.max(2, Math.round(pageH * 0.22));
  fillRect(rgba, size, pageX, pageY, pageW, headerH, HEADER);

  if (size >= 32) {
    const dot = Math.max(1, Math.round(size / 20));
    const dotY = pageY + Math.max(1, Math.floor((headerH - dot) / 2));
    let dotX = pageX + Math.max(2, Math.round(pageW * 0.12));
    for (let i = 0; i < 3; i += 1) {
      fillRect(rgba, size, dotX, dotY, dot, dot, DOT);
      dotX += dot + Math.max(1, Math.round(size * 0.04));
    }
  }

  // 本文
  const lineH = size <= 16 ? 1 : Math.max(1, Math.round(size / 20));
  const gap = size <= 16 ? 2 : Math.max(2, Math.round(size * 0.07));
  let y = pageY + headerH + Math.max(1, Math.round(size * 0.04));
  const bottom = pageY + pageH - Math.max(2, Math.round(size * 0.06));
  const maxLines = size <= 16 ? 2 : size <= 32 ? 3 : 5;
  let row = 0;
  while (y + lineH <= bottom && row < maxLines) {
    const shrink = row % 2 === 1 ? Math.round(pageW * 0.3) : Math.round(pageW * 0.14);
    fillRect(rgba, size, pageX + 1, y, Math.max(3, pageW - 2 - shrink), lineH, GRAY);
    y += gap;
    row += 1;
  }

  // スキャンライン
  const scanH = size <= 16 ? 2 : Math.max(2, Math.round(size * 0.07));
  fillRect(rgba, size, pageX, Math.floor((size - scanH) / 2), pageW, scanH, TEAL);

  return encodePng(size, size, rgba);
}

for (const size of sizes) {
  const out = join(iconDir, `${size}.png`);
  writeFileSync(out, drawIcon(size));
  console.log(`wrote ${out}`);
}
