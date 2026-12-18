import { decode } from 'fast-png';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tileHeightFor, type Tile } from '../src/features/scrollCapture/assembly';
import {
  MERGE_BAND_ROWS,
  planMergedPng,
  renderMergedPng,
} from '../src/features/scrollCapture/mergedPng';

/** Bytes of a Blob (jsdom's Blob has no arrayBuffer()). */
function bytesOf(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error('read_failed'));
    reader.readAsArrayBuffer(blob);
  });
}

function tile(index: number, width: number, height: number): Tile {
  return { index, width, height, storageKey: `${index}.png`, blob: null, error: false };
}

/** Tiles stacked the way the capture writes them: tileHeightFor(width) rows each. */
function stackedTiles(width: number, total: number): Tile[] {
  const step = tileHeightFor(width);
  const tiles: Tile[] = [];
  for (let top = 0, index = 0; top < total; top += step, index += 1) {
    tiles.push(tile(index, width, Math.min(step, total - top)));
  }
  return tiles;
}

describe('planMergedPng', () => {
  it('plans every committed tile in order, beyond the 16,384 px canvas edge', () => {
    expect(planMergedPng(true, [tile(0, 512, 8192), tile(1, 512, 8193)])).toEqual({
      width: 512,
      height: 16_385,
      tiles: [
        { key: '0.png', height: 8192, bytes: undefined },
        { key: '1.png', height: 8193, bytes: undefined },
      ],
    });
  });

  it.each([
    [1496, 28_869],
    [1496, 120_178],
    [900, 120_178],
  ])('plans the measured and longer captures (%i × %i) at every quality', (width, height) => {
    for (const preset of ['compact', 'balanced', 'ocr'] as const) {
      const plan = planMergedPng(true, stackedTiles(width, height), preset);
      if ('reason' in plan) throw new Error(plan.reason);
      expect([plan.width, plan.height]).toEqual([width, height]);
    }
  });

  it('rejects only sizes beyond the PNG format (2,147,483,647 px per side at the output scale)', () => {
    expect(planMergedPng(true, [tile(0, 1, 2 ** 31 - 1)])).not.toHaveProperty('reason');
    expect(planMergedPng(true, [tile(0, 1, 2 ** 31)])).toEqual({ reason: 'png_dimension_limit' });
    expect(planMergedPng(true, [tile(0, 1, 1_800_000_000)], 'ocr')).toEqual({
      reason: 'png_dimension_limit',
    });
  });

  it('rejects incomplete captures and inconsistent tile metadata', () => {
    const valid = tile(0, 100, 100);
    expect(planMergedPng(false, [valid])).toEqual({ reason: 'capture_incomplete' });
    for (const tiles of [
      [],
      [valid, tile(2, 100, 100)],
      [valid, tile(1, 101, 100)],
      [valid, { ...tile(1, 100, 100), storageKey: '0.png' }],
      [{ ...valid, storageKey: '' }],
      [{ ...valid, error: true }],
      [{ ...valid, height: 0 }],
    ]) {
      expect(planMergedPng(true, tiles)).toEqual({ reason: 'invalid_tiles' });
    }
  });
});

/** Colour of a source row: every row and channel differs, and the alpha stays opaque. */
function sourcePixel(row: number, x: number): [number, number, number, number] {
  return [row & 255, (row >> 8) & 255, (x * 7 + (row >> 16) * 50) & 255, 255];
}

type Draw = { sy: number; sh: number; dy: number; dh: number; canvasHeight: number };

/**
 * Replaces OffscreenCanvas and createImageBitmap with fakes. A drawn bitmap fills each canvas
 * row with the source row its centre maps to (nearest row), so the rows read back show which
 * source rows were placed where.
 */
function fakeCanvases(tiles: readonly Tile[]) {
  const tops = new Map<string, { top: number; height: number; width: number }>();
  let top = 0;
  for (const entry of tiles) {
    tops.set(entry.storageKey!, { top, height: entry.height, width: entry.width });
    top += entry.height;
  }
  const record = {
    canvases: [] as { width: number; height: number }[],
    draws: [] as Draw[],
    decoded: [] as string[],
    open: 0,
    maxOpen: 0,
  };
  class FakeCanvas {
    width: number;
    height: number;
    private rows: (number | null)[];
    private pixels: Uint8ClampedArray;
    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
      this.rows = new Array<number | null>(height).fill(null);
      this.pixels = new Uint8ClampedArray(width * height * 4);
      record.canvases.push({ width, height });
    }
    getContext() {
      return {
        clearRect: () => {
          this.rows.fill(null);
          this.pixels.fill(0);
        },
        drawImage: (
          bitmap: { tileTop: number },
          _sx: number,
          sy: number,
          _sw: number,
          sh: number,
          _dx: number,
          dy: number,
          _dw: number,
          dh: number,
        ) => {
          record.draws.push({ sy, sh, dy, dh, canvasHeight: this.height });
          for (let row = Math.max(0, Math.ceil(dy - 0.5)); row < this.height; row += 1) {
            const centre = row + 0.5;
            if (centre >= dy + dh) break;
            const source = Math.floor(sy + ((centre - dy) * sh) / dh);
            this.rows[row] = bitmap.tileTop + source;
            for (let x = 0; x < this.width; x += 1) {
              this.pixels.set(sourcePixel(bitmap.tileTop + source, x), (row * this.width + x) * 4);
            }
          }
        },
        getImageData: (_x: number, y: number, width: number, rows: number) => ({
          data: this.pixels.slice(y * width * 4, (y + rows) * width * 4),
        }),
        putImageData: (image: { data: Uint8ClampedArray }, _x: number, y: number) => {
          this.pixels.set(image.data, y * this.width * 4);
        },
      };
    }
  }
  vi.stubGlobal('OffscreenCanvas', FakeCanvas);
  vi.stubGlobal('createImageBitmap', async (blob: Blob & { key?: string }) => {
    const found = tops.get(blob.key ?? '');
    if (!found) throw new Error('unknown tile');
    record.decoded.push(blob.key!);
    record.open += 1;
    record.maxOpen = Math.max(record.maxOpen, record.open);
    return {
      width: found.width,
      height: found.height,
      tileTop: found.top,
      close: () => {
        record.open -= 1;
      },
    };
  });
  const read = async (key: string) => {
    const blob = new Blob([new Uint8Array(10)]) as Blob & { key?: string };
    blob.key = key;
    return blob;
  };
  return { record, read };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('renderMergedPng (streamed from the stored tiles)', () => {
  it('writes the tiles row for row into one PNG taller than 16,384 px', async () => {
    const width = 24;
    const tiles = [tile(0, width, 7000), tile(1, width, 7000), tile(2, width, 6000)];
    const plan = planMergedPng(true, tiles);
    if ('reason' in plan) throw new Error(plan.reason);
    const { record, read } = fakeCanvases(tiles);

    const result = await renderMergedPng(plan, read, 'balanced');
    if ('reason' in result) throw new Error(result.reason);
    expect(result.png.type).toBe('image/png');
    const decoded = decode(await bytesOf(result.png));

    expect([decoded.width, decoded.height]).toEqual([width, 20_000]);
    const data = decoded.data as Uint8Array;
    for (let row = 0; row < 20_000; row += 1) {
      for (const x of [0, width - 1]) {
        expect([...data.subarray((row * width + x) * 4, (row * width + x) * 4 + 4)]).toEqual(
          sourcePixel(row, x),
        );
      }
    }
    expect(record.decoded).toEqual(['0.png', '1.png', '2.png']);
    expect(record.maxOpen).toBe(1);
    expect(record.open).toBe(0);
    // Only band canvases: no canvas holds a tile or the whole image.
    expect(Math.max(...record.canvases.map((canvas) => canvas.height))).toBeLessThan(
      MERGE_BAND_ROWS + 16,
    );
  });

  it.each([
    ['compact', 0.75],
    ['ocr', 1.25],
  ] as const)(
    '%s: scales each tile onto the same output rows as one canvas, in grey',
    async (preset, scale) => {
      const width = 20;
      const tiles = [tile(0, width, 1111), tile(1, width, 1889)];
      const plan = planMergedPng(true, tiles, preset);
      if ('reason' in plan) throw new Error(plan.reason);
      const { read } = fakeCanvases(tiles);

      const result = await renderMergedPng(plan, read, preset);
      if ('reason' in result) throw new Error(result.reason);
      const decoded = decode(await bytesOf(result.png));

      const outWidth = Math.round(width * scale);
      const outHeight = Math.round(3000 * scale);
      expect([decoded.width, decoded.height]).toEqual([outWidth, outHeight]);
      // Tile 0 fills output rows [0, round(1111 × scale)); tile 1 the rest, as in one canvas.
      const boundary = Math.round(1111 * scale);
      const data = decoded.data as Uint8Array;
      const grey = (row: number) => {
        const [r, g, b] = sourcePixel(row, 0);
        return Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      };
      let previous = -1;
      for (let row = 0; row < outHeight; row += 1) {
        const pixel = [...data.subarray(row * outWidth * 4, row * outWidth * 4 + 4)];
        // The fake maps each output row to one source row; find which one by its colour.
        const tileTop = row < boundary ? 0 : 1111;
        const tileRows = row < boundary ? 1111 : 1889;
        const top = row < boundary ? 0 : boundary;
        const bottom = row < boundary ? boundary : outHeight;
        const source = tileTop + Math.floor(((row - top + 0.5) * tileRows) / (bottom - top));
        // Both presets are greyscale (QUALITY_PRESETS), with the formula of applyGrayscale.
        expect(pixel).toEqual([grey(source), grey(source), grey(source), 255]);
        expect(source).toBeGreaterThanOrEqual(previous);
        previous = source;
      }
    },
  );

  it('reads each tile once, closes it, and reports a tile that cannot be decoded', async () => {
    const tiles = [tile(0, 10, 300), tile(1, 10, 300)];
    const plan = planMergedPng(true, tiles);
    if ('reason' in plan) throw new Error(plan.reason);
    const { record } = fakeCanvases(tiles);
    const result = await renderMergedPng(
      plan,
      async (key) => {
        if (key === '1.png') throw new Error('gone');
        const blob = new Blob([new Uint8Array(10)]) as Blob & { key?: string };
        blob.key = key;
        return blob;
      },
      'balanced',
    );
    expect(result).toEqual({ reason: 'tile_decode_failed' });
    expect(record.open).toBe(0);
  });

  it('reports a stored tile whose size differs from the plan', async () => {
    const tiles = [{ ...tile(0, 10, 300), bytes: 11 }];
    const plan = planMergedPng(true, tiles);
    if ('reason' in plan) throw new Error(plan.reason);
    const { read } = fakeCanvases(tiles);
    expect(await renderMergedPng(plan, read, 'balanced')).toEqual({ reason: 'invalid_tiles' });
  });

  it('reports a canvas the browser cannot create', async () => {
    const tiles = [tile(0, 10, 300)];
    const plan = planMergedPng(true, tiles);
    if ('reason' in plan) throw new Error(plan.reason);
    const { read } = fakeCanvases(tiles);
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext() {
          return null;
        }
      },
    );
    expect(await renderMergedPng(plan, read, 'balanced')).toEqual({
      reason: 'canvas_encode_failed',
    });
  });
});
