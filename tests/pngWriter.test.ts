import { crc32, inflateSync } from 'node:zlib';
import { decode } from 'fast-png';
import { describe, expect, it } from 'vitest';

import { createPngWriter } from '../src/features/scrollCapture/pngWriter';

/** Deterministic RGBA rows: a different value in every channel of every pixel. */
function noise(width: number, rows: number, seed: number): Uint8Array {
  const data = new Uint8Array(width * rows * 4);
  let state = seed >>> 0 || 1;
  for (let i = 0; i < data.length; i += 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    data[i] = state >>> 24;
  }
  return data;
}

/** Bytes of a Blob (jsdom's Blob has no arrayBuffer()). */
function bytesOf(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error('read_failed'));
    reader.readAsArrayBuffer(blob);
  });
}

/** Writes `image` in bands of the given row counts (cycled) and returns the PNG bytes. */
async function encode(
  width: number,
  height: number,
  image: Uint8Array,
  bands: readonly number[],
  options?: Parameters<typeof createPngWriter>[2],
) {
  const writer = createPngWriter(width, height, options);
  let row = 0;
  for (let i = 0; row < height; i += 1) {
    const rows = Math.min(bands[i % bands.length]!, height - row);
    writer.write(image.subarray(row * width * 4, (row + rows) * width * 4), rows);
    row += rows;
  }
  return bytesOf(writer.finish());
}

type Chunk = { type: string; data: Uint8Array; crc: number };

function chunksOf(png: Uint8Array): Chunk[] {
  expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const chunks: Chunk[] = [];
  for (let at = 8; at < png.length;) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    const data = png.subarray(at + 8, at + 8 + length);
    chunks.push({ type, data, crc: view.getUint32(at + 8 + length) });
    at += 12 + length;
  }
  return chunks;
}

/** Filter type byte of every row, read from the inflated IDAT stream. */
function filterTypes(png: Uint8Array, width: number, height: number): number[] {
  const idat = chunksOf(png).filter((chunk) => chunk.type === 'IDAT');
  const raw = inflateSync(Buffer.concat(idat.map((chunk) => chunk.data)));
  expect(raw.length).toBe((width * 4 + 1) * height);
  return Array.from({ length: height }, (_, row) => raw[row * (width * 4 + 1)]!);
}

describe('createPngWriter', () => {
  it('writes RGBA rows that an independent decoder reads back exactly', async () => {
    const image = noise(37, 23, 7);
    const png = await encode(37, 23, image, [1, 5, 17]);
    const decoded = decode(png);
    expect([decoded.width, decoded.height, decoded.channels, decoded.depth]).toEqual([
      37, 23, 4, 8,
    ]);
    expect(Buffer.from(decoded.data as Uint8Array).equals(Buffer.from(image))).toBe(true);
  });

  it('gives the same pixels whatever the band sizes', async () => {
    const image = noise(19, 64, 3);
    const one = decode(await encode(19, 64, image, [64])).data;
    const single = decode(await encode(19, 64, image, [1])).data;
    const mixed = decode(await encode(19, 64, image, [3, 1, 30, 7])).data;
    expect(Buffer.from(single as Uint8Array).equals(Buffer.from(one as Uint8Array))).toBe(true);
    expect(Buffer.from(mixed as Uint8Array).equals(Buffer.from(one as Uint8Array))).toBe(true);
  });

  it('chooses a filter per row, and each of the five filter types round-trips', async () => {
    const width = 48;
    const height = 60;
    const image = new Uint8Array(width * height * 4);
    for (let row = 0; row < height; row += 1) {
      for (let x = 0; x < width; x += 1) {
        const at = (row * width + x) * 4;
        const kind = Math.floor(row / 12);
        // Flat rows, horizontal ramps, rows repeating the row above, and smooth 2D gradients.
        const value =
          kind === 0
            ? 200
            : kind === 1
              ? x * 5
              : kind === 2
                ? (x * 37) % 256
                : kind === 3
                  ? (x * 3 + row * 4) % 256
                  : (x * x + row * 7) % 256;
        image.set([value, (value * 3) % 256, 255 - value, 255], at);
      }
    }
    const png = await encode(width, height, image, [5, 11]);
    const decoded = decode(png);
    expect(Buffer.from(decoded.data as Uint8Array).equals(Buffer.from(image))).toBe(true);
    const used = new Set(filterTypes(png, width, height));
    expect([...used].every((type) => type >= 0 && type <= 4)).toBe(true);
    expect(used.size).toBeGreaterThanOrEqual(2);

    for (const filter of [0, 1, 2, 3, 4] as const) {
      for (const source of [image, noise(width, height, filter + 1)]) {
        const fixed = await encode(width, height, source, [7], { filter });
        expect(new Set(filterTypes(fixed, width, height))).toEqual(new Set([filter]));
        const back = decode(fixed).data as Uint8Array;
        expect(Buffer.from(back).equals(Buffer.from(source))).toBe(true);
      }
    }
  });

  it('writes IHDR first, IEND last, and chunk CRCs over type and data', async () => {
    const png = await encode(5, 4, noise(5, 4, 11), [4]);
    const chunks = chunksOf(png);
    expect(chunks[0]!.type).toBe('IHDR');
    expect(chunks.at(-1)!.type).toBe('IEND');
    expect(chunks.at(-1)!.data.length).toBe(0);
    const ihdr = new DataView(chunks[0]!.data.buffer, chunks[0]!.data.byteOffset, 13);
    expect([ihdr.getUint32(0), ihdr.getUint32(4)]).toEqual([5, 4]);
    // Bit depth 8, colour type 6 (RGBA), deflate, adaptive filtering, no interlace.
    expect([...chunks[0]!.data.subarray(8)]).toEqual([8, 6, 0, 0, 0]);
    const types = chunks.map((chunk) => chunk.type);
    expect(types.slice(1, -1).every((type) => type === 'IDAT')).toBe(true);
    for (const chunk of chunks) {
      const typed = Buffer.concat([Buffer.from(chunk.type, 'latin1'), Buffer.from(chunk.data)]);
      expect(chunk.crc).toBe(crc32(typed));
    }
  });

  it('spreads the compressed stream over several IDAT chunks and Blob parts', async () => {
    const image = noise(200, 300, 5);
    const png = await encode(200, 300, image, [32], { partBytes: 4096 });
    expect(chunksOf(png).filter((chunk) => chunk.type === 'IDAT').length).toBeGreaterThan(1);
    expect(Buffer.from(decode(png).data as Uint8Array).equals(Buffer.from(image))).toBe(true);
  });

  it('encodes images taller than 100,000 rows', async () => {
    const width = 3;
    const height = 120_178;
    const image = new Uint8Array(width * height * 4);
    for (let row = 0; row < height; row += 1) {
      for (let x = 0; x < width; x += 1) {
        image.set([row & 255, (row >> 8) & 255, (row >> 16) * 40 + x, 255], (row * width + x) * 4);
      }
    }
    const decoded = decode(await encode(width, height, image, [1000]));
    expect([decoded.width, decoded.height]).toEqual([width, height]);
    expect(Buffer.from(decoded.data as Uint8Array).equals(Buffer.from(image))).toBe(true);
  });

  it('rejects writes past the declared height and finishing before the last row', () => {
    const writer = createPngWriter(2, 3);
    writer.write(new Uint8Array(2 * 2 * 4), 2);
    expect(() => writer.write(new Uint8Array(2 * 2 * 4), 2)).toThrow('png_row_mismatch');
    expect(() => writer.finish()).toThrow('png_row_mismatch');
  });

  it('rejects rows whose length is not width × rows × 4', () => {
    const writer = createPngWriter(3, 2);
    expect(() => writer.write(new Uint8Array(3 * 4 - 1), 1)).toThrow('png_row_mismatch');
    expect(() => writer.write(new Uint8Array(0), 0)).toThrow('png_row_mismatch');
  });

  it('rejects sizes outside the PNG limits (1 to 2,147,483,647 per side)', () => {
    for (const [width, height] of [
      [0, 1],
      [1, 0],
      [2 ** 31, 1],
      [1, 2 ** 31],
      [1.5, 1],
    ] as const) {
      expect(() => createPngWriter(width, height)).toThrow('png_dimension_limit');
    }
  });
});
