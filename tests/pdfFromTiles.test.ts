import { afterEach, describe, expect, it, vi } from 'vitest';
import { tileHeightFor, type Tile } from '../src/features/scrollCapture/assembly';
import { QUALITY_PRESETS } from '../src/features/capture/constants';
import { A4_PORTRAIT_PT, planPdfSlices } from '../src/features/capture/exportCapture';
import {
  pageOutputHeight,
  planPdfFromTiles,
  renderPdfFromTiles,
  scaledSliceRows,
  tileSlicesForPage,
  type PdfTile,
  type TilePageSlice,
} from '../src/features/capture/pdfFromTiles';
import type { QualityPreset } from '../src/features/capture/schema';
import { inspectPdf, TINY_JPEG, TINY_JPEG_BASE64 } from './helpers/pdfInspect';

/** 10mm in points: the top margin, and the least bottom margin, of every PDF page. */
const MARGIN_PT = (10 * 72) / 25.4;

function tile(index: number, width: number, height: number, bytes = 10): PdfTile {
  return {
    index,
    width,
    height,
    storageKey: `${index}.png`,
    bytes,
    error: false,
  };
}

describe('planPdfFromTiles', () => {
  it('rejects incomplete or inconsistent tiles before allocating pages', () => {
    expect(planPdfFromTiles(false, [tile(0, 100, 100)])).toEqual({ reason: 'capture_incomplete' });
    expect(planPdfFromTiles(true, [])).toEqual({ reason: 'invalid_tiles' });
    expect(planPdfFromTiles(true, [tile(0, 100, 100), tile(2, 100, 100)])).toEqual({
      reason: 'invalid_tiles',
    });
    expect(planPdfFromTiles(true, [tile(0, 100, 100), tile(1, 120, 100)])).toEqual({
      reason: 'invalid_tiles',
    });
    expect(planPdfFromTiles(true, [{ ...tile(0, 100, 100), storageKey: '' }])).toEqual({
      reason: 'invalid_tiles',
    });
  });

  it('covers every source row exactly once across page slices', () => {
    const tiles = [tile(0, 800, 5000), tile(1, 800, 5000), tile(2, 800, 2500)];
    const plan = planPdfFromTiles(true, tiles);
    if ('reason' in plan) throw new Error(plan.reason);
    expect(plan.width).toBe(800);
    expect(plan.height).toBe(12_500);
    expect(plan.pages.reduce((sum, page) => sum + page.height, 0)).toBe(12_500);
    let y = 0;
    for (const page of plan.pages) {
      expect(page.top).toBe(y);
      expect(page.height).toBeGreaterThan(0);
      y += page.height;
    }
    expect(y).toBe(12_500);
  });

  it('lays the rows out on A4 portrait pages at the paper width', () => {
    const tiles = [tile(0, 800, 5000), tile(1, 800, 5000), tile(2, 800, 2500)];
    const plan = planPdfFromTiles(true, tiles);
    if ('reason' in plan) throw new Error(plan.reason);
    const slices = planPdfSlices(800, 12_500);
    expect(plan.pageWidthPt).toBe(A4_PORTRAIT_PT.width);
    expect(plan.pageHeightPt).toBe(A4_PORTRAIT_PT.height);
    expect(plan.marginTopPt).toBeCloseTo(MARGIN_PT, 12);
    expect(plan.contentHeightPt).toBeCloseTo(A4_PORTRAIT_PT.height - 2 * MARGIN_PT, 12);
    expect(plan.pageRows).toBe(1055);
    expect(plan.scale).toBeCloseTo(A4_PORTRAIT_PT.width / 800, 12);
    expect(plan.pageRows).toBe(slices.sliceHeightSrc);
    expect(plan.pages).toHaveLength(slices.pageCount);
    for (const [index, page] of plan.pages.entries()) {
      const last = index === plan.pages.length - 1;
      if (!last) expect(page.height).toBe(slices.sliceHeightSrc);
      expect(page.imageHeightPt).toBeCloseTo(page.height * plan.scale, 9);
      expect(page.imageHeightPt).toBeLessThanOrEqual(plan.contentHeightPt);
    }
    expect(plan.pages.at(-1)!.height).toBe(12_500 - (slices.pageCount - 1) * slices.sliceHeightSrc);
  });

  it('accepts assembly tiles with storage keys', () => {
    const assemblyTile: Tile = {
      index: 0,
      width: 10,
      height: 10,
      blob: null,
      storageKey: '0.png',
      bytes: 3,
      error: false,
    };
    expect(planPdfFromTiles(true, [assemblyTile])).not.toHaveProperty('reason');
  });
});

describe('tileSlicesForPage', () => {
  it('splits tiles across a page boundary without gaps or duplicate rows', () => {
    const plan = planPdfFromTiles(true, [tile(0, 4, 6), tile(1, 4, 6)], {
      width: 4,
      height: 10,
      marginY: 0,
    });
    if ('reason' in plan) throw new Error(plan.reason);
    expect(plan.pages).toHaveLength(2);

    const covered = new Array(12).fill(0);
    for (const page of plan.pages) {
      const slices = tileSlicesForPage(plan, page);
      let local = 0;
      for (const slice of slices) {
        expect(slice.srcH).toBeGreaterThan(0);
        expect(slice.destY).toBe(slice.tileTop + slice.srcY - page.top);
        for (let row = 0; row < slice.srcH; row += 1) {
          covered[slice.tileTop + slice.srcY + row] += 1;
        }
        local += slice.srcH;
      }
      expect(local).toBe(page.height);
    }
    expect(covered.every((count) => count === 1)).toBe(true);
  });
});

/** Tiles stacked the way the capture writes them: tileHeightFor(width) rows each. */
function stackedTiles(width: number, total: number): PdfTile[] {
  const step = tileHeightFor(width);
  const tiles: PdfTile[] = [];
  for (let top = 0, index = 0; top < total; top += step, index += 1) {
    tiles.push(tile(index, width, Math.min(step, total - top)));
  }
  return tiles;
}

type RowSpan = { destTop: number; destHeight: number };

/** Rows of a page canvas that no span draws (gaps) or that are drawn again (overlaps). */
function spanDefects(spans: readonly RowSpan[], outHeight: number) {
  let cursor = 0;
  let gaps = 0;
  let overlaps = 0;
  for (const span of spans) {
    if (span.destTop > cursor) gaps += span.destTop - cursor;
    if (span.destTop < cursor) overlaps += cursor - span.destTop;
    cursor = span.destTop + span.destHeight;
  }
  if (cursor < outHeight) gaps += outHeight - cursor;
  if (cursor > outHeight) overlaps += cursor - outHeight;
  return { gaps, overlaps };
}

const presetNames = Object.keys(QUALITY_PRESETS) as QualityPreset[];

function pageDefects(
  width: number,
  total: number,
  scale: number,
  rows: (slice: TilePageSlice, scale: number) => RowSpan,
) {
  const plan = planPdfFromTiles(true, stackedTiles(width, total));
  if ('reason' in plan) throw new Error(plan.reason);
  const found: { top: number; gaps: number; overlaps: number }[] = [];
  for (const page of plan.pages) {
    const spans = tileSlicesForPage(plan, page).map((slice) => rows(slice, scale));
    const defects = spanDefects(spans, pageOutputHeight(page, scale));
    if (defects.gaps || defects.overlaps) found.push({ top: page.top, ...defects });
  }
  return found;
}

describe('scaledSliceRows', () => {
  it.each(presetNames)(
    '%s: the slices of each page cover its output rows once for widths 320-3840',
    (name) => {
      const scale = QUALITY_PRESETS[name].scale;
      const defects: unknown[] = [];
      for (let width = 320; width <= 3840; width += 1) {
        // One page plus one row leaves a one-row last page; the others end on larger remainders.
        const onePagePlusOne = planPdfSlices(width, 1).sliceHeightSrc + 1;
        for (const total of [1, onePagePlusOne, 30_000, 35_746, 120_178]) {
          const found = pageDefects(width, total, scale, scaledSliceRows);
          if (found.length) defects.push({ width, total, found });
        }
      }
      expect(defects).toEqual([]);
    },
    30_000,
  );

  it('keeps the rows of a one-row slice inside the page when the scale shrinks it away', () => {
    const slice: TilePageSlice = {
      key: 'k',
      bytes: 1,
      tileTop: 0,
      srcY: 0,
      srcH: 1,
      destY: 2,
    };
    const rows = scaledSliceRows(slice, 0.75);
    expect(rows.destTop).toBe(2);
    expect(rows.destHeight).toBeGreaterThanOrEqual(0);
    expect(rows.destTop + rows.destHeight).toBeLessThanOrEqual(3);
  });

  it('flags rounding each slice on its own (coverage check control, widths 1036 and 1920)', () => {
    const perSlice = (slice: TilePageSlice, scale: number): RowSpan => ({
      destTop: Math.round(slice.destY * scale),
      destHeight: Math.round(slice.srcH * scale),
    });
    const total = (width: number, name: QualityPreset, kind: 'gaps' | 'overlaps') =>
      pageDefects(width, 35_746, QUALITY_PRESETS[name].scale, perSlice).reduce(
        (sum, page) => sum + page[kind],
        0,
      );
    expect(total(1036, 'ocr', 'gaps')).toBeGreaterThan(0);
    expect(total(1036, 'compact', 'gaps')).toBeGreaterThan(0);
    expect(total(1920, 'compact', 'overlaps')).toBeGreaterThan(0);
    expect(pageDefects(1920, 35_746, QUALITY_PRESETS.balanced.scale, perSlice)).toEqual([]);
  });
});

type Draw = {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  dx: number;
  dy: number;
  dw: number;
  dh: number;
  tileTop: number;
};
type PageCanvas = { width: number; height: number; draws: Draw[] };

/** A white source row with glyph strokes on text rows, as RGBA. */
function textRow(text: boolean, row: number, width: number) {
  const data = new Uint8ClampedArray(width * 4).fill(255);
  for (let x = 20; x < width - 20; x += 1) {
    if (text && (x * 7 + row * 13) % 11 < 3) data.set([13, 13, 13, 255], x * 4);
  }
  return data;
}

/**
 * Replaces OffscreenCanvas and createImageBitmap with recorders; returns the page canvases.
 * Canvases read for page breaks (`willReadFrequently`) return the source rows of `content`.
 */
function recordCanvases(
  tiles: readonly PdfTile[],
  content: (row: number, width: number) => Uint8ClampedArray = (_, width) =>
    new Uint8ClampedArray(width * 4).fill(255),
) {
  const canvases: PageCanvas[] = [];
  const windows: { top: number; rows: number }[] = [];
  const tops = new Map<string, { top: number; height: number }>();
  let top = 0;
  for (const entry of tiles) {
    tops.set(entry.storageKey!, { top, height: entry.height });
    top += entry.height;
  }
  class FakeCanvas {
    width: number;
    height: number;
    private readonly record: PageCanvas;
    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
      this.record = { width, height, draws: [] };
    }
    getContext(_id: string, options?: { willReadFrequently?: boolean }) {
      if (options?.willReadFrequently) {
        const sources: { dy: number; sh: number; row: number }[] = [];
        return {
          drawImage: (
            bitmap: { tileTop: number },
            _sx: number,
            sy: number,
            _sw: number,
            sh: number,
            _dx: number,
            dy: number,
          ) => {
            sources.push({ dy, sh, row: bitmap.tileTop + sy });
          },
          getImageData: (_x: number, _y: number, width: number, rows: number) => {
            const top = sources[0]?.row ?? 0;
            windows.push({ top, rows });
            const data = new Uint8ClampedArray(width * rows * 4);
            for (const source of sources) {
              for (let r = 0; r < source.sh; r += 1) {
                data.set(content(source.row + r, width), (source.dy + r) * width * 4);
              }
            }
            return { data };
          },
        };
      }
      canvases.push(this.record);
      return {
        fillStyle: '',
        fillRect: () => undefined,
        getImageData: () => ({ data: new Uint8ClampedArray(8) }),
        putImageData: () => undefined,
        drawImage: (
          bitmap: { tileTop: number },
          sx: number,
          sy: number,
          sw: number,
          sh: number,
          dx: number,
          dy: number,
          dw: number,
          dh: number,
        ) => {
          this.record.draws.push({ sx, sy, sw, sh, dx, dy, dw, dh, tileTop: bitmap.tileTop });
        },
      };
    }
    convertToBlob() {
      return Promise.resolve(new Blob([TINY_JPEG], { type: 'image/jpeg' }));
    }
  }
  const bitmaps = { decoded: [] as string[], closed: 0 };
  vi.stubGlobal('OffscreenCanvas', FakeCanvas);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    fillStyle: '',
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    fillRect: () => undefined,
    fillText: () => undefined,
    measureText: (text: string) => ({ width: text.length * 8 }),
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(
    `data:image/png;base64,${TINY_JPEG_BASE64}`,
  );
  vi.stubGlobal('createImageBitmap', async (blob: Blob & { key?: string }) => {
    const found = tops.get(blob.key ?? '');
    if (!found) throw new Error('unknown tile');
    bitmaps.decoded.push(blob.key!);
    return {
      width: 0,
      height: found.height,
      tileTop: found.top,
      close: () => {
        bitmaps.closed += 1;
      },
    };
  });
  const read = async (key: string) => {
    const blob = new Blob([new Uint8Array(10)]) as Blob & { key?: string };
    blob.key = key;
    return blob;
  };
  return { canvases, windows, read, bitmaps };
}

describe('renderPdfFromTiles page canvases', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    ['compact', 1920],
    ['balanced', 1920],
    ['ocr', 1920],
    ['ocr', 1905],
    ['compact', 1036],
  ] as const)(
    '%s at width %i draws every tile edge flush against its neighbour',
    async (name, width) => {
      const tiles = stackedTiles(width, 35_746);
      const plan = planPdfFromTiles(true, tiles);
      if ('reason' in plan) throw new Error(plan.reason);
      const { canvases, read } = recordCanvases(tiles);

      const result = await renderPdfFromTiles(plan, read, name);
      if ('reason' in result) throw new Error(result.reason);

      expect(result.pages).toBe(plan.pages.length);
      expect(result.coveredRows).toBe(35_746);
      expect(canvases).toHaveLength(plan.pages.length);
      const outWidth = Math.round(width * QUALITY_PRESETS[name].scale);
      for (const [index, canvas] of canvases.entries()) {
        const page = plan.pages[index]!;
        expect(canvas.height).toBe(pageOutputHeight(page, QUALITY_PRESETS[name].scale));
        expect(
          spanDefects(
            canvas.draws.map((d) => ({ destTop: d.dy, destHeight: d.dh })),
            canvas.height,
          ),
        ).toEqual({ gaps: 0, overlaps: 0 });
        let sourceRow = page.top;
        for (const draw of canvas.draws) {
          expect(draw.tileTop + draw.sy).toBe(sourceRow);
          expect(draw.dx).toBe(0);
          expect(draw.dw).toBe(outWidth);
          sourceRow += draw.sh;
        }
        expect(sourceRow).toBe(page.top + page.height);
      }
    },
  );

  it.each(presetNames)(
    '%s: every page is A4 portrait with the image at the paper width between 10mm margins',
    async (name) => {
      const tiles = stackedTiles(1496, 30_000);
      const plan = planPdfFromTiles(true, tiles);
      if ('reason' in plan) throw new Error(plan.reason);
      const { read } = recordCanvases(tiles);

      const result = await renderPdfFromTiles(plan, read, name);
      if ('reason' in result) throw new Error(result.reason);
      const pages = await inspectPdf(result.pdf);

      expect(pages).toHaveLength(plan.pages.length);
      expect(plan.pageRows).toBe(1973);
      expect(plan.pages.length).toBe(Math.ceil(30_000 / 1973));
      for (const [index, page] of pages.entries()) {
        const span = plan.pages[index]!;
        expect(page.mediaBox).toEqual([0, 0, 595.28, 841.89]);
        expect(page.draws).toHaveLength(2);
        const header = page.draws[0]!;
        const draw = page.draws[1]!;
        expect(Math.abs(header.d - MARGIN_PT)).toBeLessThanOrEqual(0.011);
        expect(Math.abs(header.f + header.d - 841.89)).toBeLessThanOrEqual(0.011);
        // jsPDF writes placement numbers with two decimals.
        expect(Math.abs(draw.a - 595.28)).toBeLessThanOrEqual(0.006);
        expect(Math.abs(draw.d - span.height * (595.28 / 1496))).toBeLessThanOrEqual(0.006);
        expect([draw.b, draw.c, draw.e]).toEqual([0, 0, 0]);
        // The image starts 10mm below the top edge and ends at least 10mm above the bottom.
        expect(Math.abs(draw.f + draw.d - (841.89 - MARGIN_PT))).toBeLessThanOrEqual(0.011);
        expect(draw.f).toBeGreaterThanOrEqual(MARGIN_PT - 0.006);
      }
      expect(pages.at(-1)!.draws[1]!.d).toBeLessThan(841.89 - 2 * MARGIN_PT - 1);
    },
  );

  it('decodes each tile at most once per pass while consecutive pages share it, and closes every bitmap', async () => {
    const tiles = stackedTiles(900, 120_178);
    const plan = planPdfFromTiles(true, tiles);
    if ('reason' in plan) throw new Error(plan.reason);
    expect(plan.pages.length).toBeGreaterThan(tiles.length);
    const { read, bitmaps } = recordCanvases(tiles);

    const result = await renderPdfFromTiles(plan, read, 'balanced');
    if ('reason' in result) throw new Error(result.reason);

    const keys = tiles.map((entry) => entry.storageKey!);
    // The break search reads the rows around each break in order, then the pages are drawn.
    const search = bitmaps.decoded.slice(0, bitmaps.decoded.length - keys.length);
    expect(bitmaps.decoded.slice(search.length)).toEqual(keys);
    expect(search).toEqual(keys.filter((key) => search.includes(key)));
    expect(search.length).toBeGreaterThan(0);
    expect(bitmaps.closed).toBe(bitmaps.decoded.length);
  });

  it('ends each page between text lines and draws every row once (the reported split)', async () => {
    const width = 900;
    const total = 30_000;
    // 1187 rows a page; lines of 30 rows with 14-row gaps put row 1187 inside a line.
    const isText = (row: number) => (row + 10) % 44 < 30;
    expect(isText(1186) && isText(1187)).toBe(true);
    const tiles = stackedTiles(width, total);
    const plan = planPdfFromTiles(true, tiles);
    if ('reason' in plan) throw new Error(plan.reason);
    const { canvases, windows, read } = recordCanvases(tiles, (row, w) =>
      textRow(isText(row), row, w),
    );

    const result = await renderPdfFromTiles(plan, read, 'balanced');
    if ('reason' in result) throw new Error(result.reason);
    const pages = await inspectPdf(result.pdf);

    expect(result.coveredRows).toBe(total);
    expect(pages).toHaveLength(result.pages);
    expect(windows).toHaveLength(result.pages - 1);
    let top = 0;
    for (const [index, canvas] of canvases.entries()) {
      const first = canvas.draws[0]!;
      expect(first.tileTop + first.sy).toBe(top);
      const rows = canvas.draws.reduce((sum, draw) => sum + draw.sh, 0);
      expect(rows).toBeLessThanOrEqual(plan.pageRows);
      expect(
        spanDefects(
          canvas.draws.map((d) => ({ destTop: d.dy, destHeight: d.dh })),
          canvas.height,
        ),
      ).toEqual({ gaps: 0, overlaps: 0 });
      expect(Math.abs(pages[index]!.draws[1]!.d - rows * (595.28 / width))).toBeLessThanOrEqual(
        0.006,
      );
      expect(pages[index]!.mediaBox).toEqual([0, 0, 595.28, 841.89]);
      if (index < canvases.length - 1) {
        expect(rows).toBeGreaterThanOrEqual(plan.pageRows - Math.floor(plan.pageRows * 0.2));
        expect(isText(top + rows - 1)).toBe(false);
        expect(isText(top + rows)).toBe(false);
      }
      top += rows;
    }
    expect(top).toBe(total);
  });

  it('keeps the fixed breaks for tiles without blank rows', async () => {
    const tiles = stackedTiles(900, 10_000);
    const plan = planPdfFromTiles(true, tiles);
    if ('reason' in plan) throw new Error(plan.reason);
    const { canvases, read } = recordCanvases(tiles, (row, w) => textRow(true, row, w));
    const result = await renderPdfFromTiles(plan, read, 'balanced');
    if ('reason' in result) throw new Error(result.reason);
    expect(canvases.map((canvas) => canvas.draws.reduce((sum, d) => sum + d.sh, 0))).toEqual(
      plan.pages.map((page) => page.height),
    );
  });

  it('closes the held tile bitmap when a later tile fails to decode', async () => {
    const tiles = stackedTiles(900, 30_000);
    const plan = planPdfFromTiles(true, tiles);
    if ('reason' in plan) throw new Error(plan.reason);
    const { read, bitmaps } = recordCanvases(tiles);
    const failing = async (key: string) => {
      if (key === tiles[2]!.storageKey) throw new Error('opfs read failed');
      return read(key);
    };

    expect(await renderPdfFromTiles(plan, failing, 'balanced')).toEqual({
      reason: 'tile_decode_failed',
    });
    expect(bitmaps.decoded).toEqual([tiles[0]!.storageKey, tiles[1]!.storageKey]);
    expect(bitmaps.closed).toBe(2);
  });
});
