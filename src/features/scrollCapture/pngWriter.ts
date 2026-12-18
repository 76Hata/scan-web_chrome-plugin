import { Zlib } from 'fflate';

/** Largest width or height a PNG can declare (PNG specification, IHDR). */
export const PNG_MAX_DIMENSION = 2 ** 31 - 1;

/** PNG row filter types (PNG specification, filter method 0). */
export type PngFilter = 0 | 1 | 2 | 3 | 4;

export type PngWriterOptions = {
  /** Writes every row with this filter instead of choosing one per row. */
  filter?: PngFilter;
  /** Encoded bytes gathered before they are handed to a Blob part. */
  partBytes?: number;
  /** Deflate level (0-9). */
  level?: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
};

export type PngWriter = {
  /** Appends `rows` rows of 8-bit RGBA pixels (width × rows × 4 bytes), top to bottom. */
  write(rgba: Uint8Array | Uint8ClampedArray, rows: number): void;
  /** The PNG file. Every declared row must have been written. */
  finish(): Blob;
};

const SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const BYTES_PER_PIXEL = 4;
const DEFAULT_PART_BYTES = 8 * 1024 * 1024;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i += 1) crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** A complete chunk: length, type, data and the CRC of type and data. */
function chunk(type: string, data: Uint8Array): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(12 + data.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i += 1) bytes[4 + i] = type.charCodeAt(i);
  bytes.set(data, 8);
  view.setUint32(8 + data.length, crc32(bytes, 4, 8 + data.length));
  return bytes;
}

function header(width: number, height: number): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  // Bit depth 8, colour type 6 (RGBA), deflate compression, adaptive filtering, no interlace.
  data.set([8, 6, 0, 0, 0], 8);
  return chunk('IHDR', data);
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Magnitude of a filtered byte read as a signed value. */
const weight = (v: number) => (v < 128 ? v : 256 - v);

/**
 * The filter with the smallest sum of the filtered bytes read as signed values, the heuristic
 * that libpng uses for adaptive filtering. All five sums are taken in one pass over the row.
 */
function chooseFilter(row: Uint8Array, prev: Uint8Array): PngFilter {
  let none = 0;
  let sub = 0;
  let up = 0;
  let average = 0;
  let paethSum = 0;
  for (let i = 0; i < row.length; i += 1) {
    const x = row[i]!;
    const a = i >= BYTES_PER_PIXEL ? row[i - BYTES_PER_PIXEL]! : 0;
    const b = prev[i]!;
    const c = i >= BYTES_PER_PIXEL ? prev[i - BYTES_PER_PIXEL]! : 0;
    none += weight(x);
    sub += weight((x - a) & 0xff);
    up += weight((x - b) & 0xff);
    average += weight((x - ((a + b) >> 1)) & 0xff);
    paethSum += weight((x - paeth(a, b, c)) & 0xff);
  }
  const sums = [none, sub, up, average, paethSum];
  let best = 0;
  for (let type = 1; type < sums.length; type += 1) if (sums[type]! < sums[best]!) best = type;
  return best as PngFilter;
}

/** Writes `row` filtered with `type` into `out` from `at`; `prev` is the row above. */
function filterRow(
  type: PngFilter,
  row: Uint8Array,
  prev: Uint8Array,
  out: Uint8Array,
  at: number,
): void {
  const n = row.length;
  const bpp = BYTES_PER_PIXEL;
  switch (type) {
    case 0:
      out.set(row, at);
      return;
    case 1:
      for (let i = 0; i < n; i += 1) out[at + i] = row[i]! - (i >= bpp ? row[i - bpp]! : 0);
      return;
    case 2:
      for (let i = 0; i < n; i += 1) out[at + i] = row[i]! - prev[i]!;
      return;
    case 3:
      for (let i = 0; i < n; i += 1) {
        out[at + i] = row[i]! - (((i >= bpp ? row[i - bpp]! : 0) + prev[i]!) >> 1);
      }
      return;
    default:
      for (let i = 0; i < n; i += 1) {
        const a = i >= bpp ? row[i - bpp]! : 0;
        const c = i >= bpp ? prev[i - bpp]! : 0;
        out[at + i] = row[i]! - paeth(a, prev[i]!, c);
      }
  }
}

/**
 * Streams an 8-bit RGBA PNG: rows are filtered and deflated (fflate) as they are written, and
 * the compressed data is kept in Blob parts of about `partBytes`. Only the row above the current
 * one is kept between writes, so memory does not grow with the image height.
 */
export function createPngWriter(
  width: number,
  height: number,
  options: PngWriterOptions = {},
): PngWriter {
  for (const side of [width, height]) {
    if (!Number.isInteger(side) || side < 1 || side > PNG_MAX_DIMENSION) {
      throw new Error('png_dimension_limit');
    }
  }
  const stride = width * BYTES_PER_PIXEL;
  const partBytes = options.partBytes ?? DEFAULT_PART_BYTES;
  const parts: BlobPart[] = [SIGNATURE, header(width, height)];
  let pending: Uint8Array<ArrayBuffer>[] = [];
  let pendingBytes = 0;
  const flushPending = () => {
    if (!pending.length) return;
    parts.push(new Blob(pending));
    pending = [];
    pendingBytes = 0;
  };
  const deflate = new Zlib({ level: options.level ?? 6 }, (data) => {
    if (!data.length) return;
    const idat = chunk('IDAT', data);
    pending.push(idat);
    pendingBytes += idat.length;
    if (pendingBytes >= partBytes) flushPending();
  });
  let prev: Uint8Array = new Uint8Array(stride);
  let written = 0;
  let finished = false;

  return {
    write(rgba, rows) {
      if (
        finished ||
        !Number.isInteger(rows) ||
        rows < 1 ||
        written + rows > height ||
        rgba.length !== stride * rows
      ) {
        throw new Error('png_row_mismatch');
      }
      const out = new Uint8Array((stride + 1) * rows);
      for (let r = 0; r < rows; r += 1) {
        const row = new Uint8Array(rgba.buffer, rgba.byteOffset + r * stride, stride);
        const type = options.filter ?? chooseFilter(row, prev);
        const at = r * (stride + 1);
        out[at] = type;
        // Uint8Array stores the low 8 bits, which is the modulo-256 difference PNG specifies.
        filterRow(type, row, prev, out, at + 1);
        prev = row;
      }
      // The next write reads the last row as the row above; keep a copy, not the caller's buffer.
      prev = prev.slice();
      deflate.push(out);
      written += rows;
    },
    finish() {
      if (finished || written !== height) throw new Error('png_row_mismatch');
      finished = true;
      deflate.push(new Uint8Array(0), true);
      pending.push(chunk('IEND', new Uint8Array(0)));
      flushPending();
      return new Blob(parts, { type: 'image/png' });
    },
  };
}
