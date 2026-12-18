import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SAVE_PREFS, QUALITY_PRESETS } from '../src/features/capture/constants';
import {
  A4_PORTRAIT_PT,
  buildDefaultFileName,
  buildPdfFromDrawable,
  estimateLabel,
  planPdfPageCanvases,
  planPdfSlices,
} from '../src/features/capture/exportCapture';
import type { QualityPreset } from '../src/features/capture/schema';
import { inspectPdf, TINY_JPEG_BASE64 } from './helpers/pdfInspect';
import { intersectionInViewport } from '../src/features/capture/imageOps';
import { parseSavePrefs } from '../src/features/capture/savePrefs';
import { t } from '../src/features/i18n/messages';

/** 10mm in points: the top margin, and the least bottom margin, of every PDF page. */
const MARGIN_PT = (10 * 72) / 25.4;

describe('capture helpers', () => {
  it('OCR向けプリセットはグレースケールで品質が高め', () => {
    expect(QUALITY_PRESETS.ocr.grayscale).toBe(true);
    expect(QUALITY_PRESETS.ocr.jpegQuality).toBeGreaterThan(QUALITY_PRESETS.compact.jpegQuality);
    expect(QUALITY_PRESETS.ocr.scale).toBeGreaterThan(QUALITY_PRESETS.compact.scale);
  });

  it('ファイルサイズ表示を整形する', () => {
    expect(estimateLabel(500)).toBe('500 B');
    expect(estimateLabel(2048)).toBe('2.0 KB');
    expect(estimateLabel(2 * 1024 * 1024)).toBe('2.00 MB');
  });

  it('安全なファイル名を生成する', () => {
    const name = buildDefaultFileName('a/b:c?', 'full');
    expect(name).toContain('scanweb_full_');
    expect(name).not.toMatch(/[\\/:*?"<>|]/);
  });

  it('A4縦の上下に10mmの余白を取り、余白を除いた277mmを内容の高さにする', () => {
    expect(A4_PORTRAIT_PT.marginY).toBeCloseTo((10 * 72) / 25.4, 12);
    const plan = planPdfSlices(1496, 50_000);
    expect(plan.pageWidthPt).toBe(A4_PORTRAIT_PT.width);
    expect(plan.pageHeightPt).toBe(A4_PORTRAIT_PT.height);
    expect(plan.marginTopPt).toBeCloseTo((10 * 72) / 25.4, 12);
    expect(plan.contentHeightPt).toBeCloseTo((277 * 72) / 25.4, 1);
    expect(plan.contentHeightPt).toBeCloseTo(841.89 - (20 * 72) / 25.4, 12);
    expect(plan.scale).toBeCloseTo(595.28 / 1496, 12);
    expect(plan.sliceHeightSrc).toBe(1973);
    expect(plan.pageCount).toBe(Math.ceil(50_000 / 1973));
  });

  it('1ページの行数は内容の高さを超えない最大値（幅100〜4000px）', () => {
    for (let width = 100; width <= 4000; width += 1) {
      const plan = planPdfSlices(width, 1);
      expect(plan.sliceHeightSrc * plan.scale).toBeLessThanOrEqual(plan.contentHeightPt + 1e-9);
      expect((plan.sliceHeightSrc + 1) * plan.scale).toBeGreaterThan(plan.contentHeightPt);
    }
  });

  it('内容の高さに収まる画像は1ページ', () => {
    expect(planPdfSlices(800, 1055).pageCount).toBe(1);
    expect(planPdfSlices(800, 1056).pageCount).toBe(2);
  });

  it('PDFページCanvas予算は全高Canvasより小さく、行を欠落なく覆う', () => {
    const budget = planPdfPageCanvases(800, 50_000, 1);
    expect(budget.pageWidthPt).toBe(A4_PORTRAIT_PT.width);
    expect(budget.pageHeightPt).toBe(A4_PORTRAIT_PT.height);
    expect(budget.marginTopPt).toBeCloseTo((10 * 72) / 25.4, 12);
    expect(budget.contentHeightPt).toBeCloseTo(841.89 - (20 * 72) / 25.4, 12);
    expect(budget.pages.length).toBe(Math.ceil(50_000 / 1055));
    expect(budget.peakPagePixels).toBeLessThan(budget.fullExportPixels);
    expect(budget.peakPagePixels).toBe(budget.outWidth * budget.pages[0]!.outHeight);
    let y = 0;
    for (const page of budget.pages) {
      expect(page.top).toBe(y);
      expect(page.rows).toBe(page.outHeight);
      expect(page.rows * budget.scale).toBeLessThanOrEqual(budget.contentHeightPt);
      y += page.rows;
    }
    expect(y).toBe(50_000);
  });

  it('ソース行でページ割付し、品質スケール後の行はページ間で境界を共有する', () => {
    const budget = planPdfPageCanvases(1000, 2000, 0.75);
    expect(budget.outWidth).toBe(750);
    expect(budget.outHeight).toBe(1500);
    expect(budget.pages.map((page) => page.rows)).toEqual([1319, 681]);
    expect(budget.pages.map((page) => page.outHeight)).toEqual([989, 511]);
    expect(budget.peakPagePixels).toBe(750 * 989);
  });

  it('指定したページ行でページCanvasを割り付ける', () => {
    const budget = planPdfPageCanvases(1000, 2000, 1.25, [
      { top: 0, height: 1300 },
      { top: 1300, height: 700 },
    ]);
    expect(budget.pages).toEqual([
      { top: 0, rows: 1300, outHeight: 1625 },
      { top: 1300, rows: 700, outHeight: 875 },
    ]);
  });
});

type Rgb = readonly [number, number, number];

/** A source row as RGBA: one background colour, plus glyph strokes on text rows. */
function sourceRow(text: boolean, row: number, width: number, bg: Rgb, fg: Rgb) {
  const data = new Uint8ClampedArray(width * 4);
  for (let x = 0; x < width; x += 1) {
    const colour = text && x > 20 && x < width - 20 && (x * 7 + row * 13) % 11 < 3 ? fg : bg;
    data.set([colour[0], colour[1], colour[2], 255], x * 4);
  }
  return data;
}

/** Text lines of `line` rows separated by `gap` blank rows, from row 0. */
function textLines(line: number, gap: number, bg: Rgb = [255, 255, 255], fg: Rgb = [13, 13, 13]) {
  const isText = (row: number) => row % (line + gap) < line;
  return {
    isText,
    row: (row: number, width: number) => sourceRow(isText(row), row, width, bg, fg),
  };
}

/**
 * Replaces the 2D context and JPEG encoder of canvases with recorders. Canvases read for page
 * breaks (`willReadFrequently`) return the rows of `content`; page canvases record their draws.
 */
function recordPageCanvases(
  content: (row: number, width: number) => Uint8ClampedArray = (_, width) =>
    new Uint8ClampedArray(width * 4).fill(255),
) {
  type Draw = { canvasWidth: number; canvasHeight: number; args: number[] };
  const draws: Draw[] = [];
  const windows: { top: number; rows: number }[] = [];
  const jpegQualities: unknown[] = [];
  let grayscaleReads = 0;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
    _id: string,
    options?: { willReadFrequently?: boolean },
  ) {
    if (options?.willReadFrequently) {
      let top = 0;
      return {
        drawImage: (_source: unknown, _sx: number, sy: number, _sw: number, sh: number) => {
          top = sy;
          windows.push({ top: sy, rows: sh });
        },
        getImageData: (_x: number, _y: number, width: number, rows: number) => {
          const data = new Uint8ClampedArray(width * rows * 4);
          for (let r = 0; r < rows; r += 1) data.set(content(top + r, width), r * width * 4);
          return { data };
        },
      } as unknown as CanvasRenderingContext2D;
    }
    return {
      fillStyle: '',
      font: '',
      textAlign: 'left',
      textBaseline: 'alphabetic',
      fillRect: () => undefined,
      fillText: () => undefined,
      measureText: (text: string) => ({ width: text.length * 8 }),
      drawImage: (_source: unknown, ...args: number[]) => {
        draws.push({ canvasWidth: this.width, canvasHeight: this.height, args });
      },
      getImageData: () => {
        grayscaleReads += 1;
        return { data: new Uint8ClampedArray(8) };
      },
      putImageData: () => undefined,
    } as unknown as CanvasRenderingContext2D;
  } as unknown as HTMLCanvasElement['getContext']);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(
    (_type?: string, quality?: unknown) => {
      jpegQualities.push(quality);
      return `data:image/jpeg;base64,${TINY_JPEG_BASE64}`;
    },
  );
  return { draws, windows, jpegQualities, grayscaleReads: () => grayscaleReads };
}

describe('buildPdfFromDrawable (全体・通常矩形のPDF)', () => {
  afterEach(() => vi.restoreAllMocks());

  const presets = Object.keys(QUALITY_PRESETS) as QualityPreset[];

  it.each(presets)(
    '%s: 全ページがA4縦で、画像は用紙幅いっぱいに上下10mmの余白の内側へ縦横比を保って置かれる',
    async (name) => {
      const settings = QUALITY_PRESETS[name];
      const width = 1496;
      const height = 30_000;
      const recorded = recordPageCanvases();
      const built = buildPdfFromDrawable({} as CanvasImageSource, width, height, {
        jpegQuality: settings.jpegQuality,
        qualityScale: settings.scale,
        grayscale: settings.grayscale,
      });
      const budget = planPdfPageCanvases(width, height, settings.scale);
      const pages = await inspectPdf(built.blob);

      expect(built.pageCount).toBe(budget.pages.length);
      expect(pages).toHaveLength(budget.pages.length);
      expect(built.coveredRows).toBe(budget.outHeight);
      expect(built.peakPagePixels).toBeLessThan(built.fullExportPixels);
      expect(recorded.jpegQualities.filter((quality) => quality !== undefined)).toEqual(
        budget.pages.map(() => settings.jpegQuality),
      );
      expect(recorded.grayscaleReads()).toBe(settings.grayscale ? budget.pages.length : 0);

      let naturalY = 0;
      for (const [index, page] of pages.entries()) {
        const span = budget.pages[index]!;
        expect(page.mediaBox).toEqual([0, 0, 595.28, 841.89]);
        expect(page.draws).toHaveLength(2);
        const header = page.draws[0]!;
        const draw = page.draws[1]!;
        expect(Math.abs(header.d - MARGIN_PT)).toBeLessThanOrEqual(0.011);
        expect(Math.abs(header.f + header.d - 841.89)).toBeLessThanOrEqual(0.011);
        const imageHeightPt = span.rows * (595.28 / width);
        // jsPDF writes placement numbers with two decimals.
        expect(Math.abs(draw.a - 595.28)).toBeLessThanOrEqual(0.006);
        expect(Math.abs(draw.d - imageHeightPt)).toBeLessThanOrEqual(0.006);
        expect([draw.b, draw.c, draw.e]).toEqual([0, 0, 0]);
        // The image starts 10mm below the top edge and ends at least 10mm above the bottom.
        expect(Math.abs(draw.f + draw.d - (841.89 - MARGIN_PT))).toBeLessThanOrEqual(0.011);
        expect(draw.f).toBeGreaterThanOrEqual(MARGIN_PT - 0.006);

        const call = recorded.draws[index]!;
        expect([call.canvasWidth, call.canvasHeight]).toEqual([budget.outWidth, span.outHeight]);
        expect(call.args).toEqual([
          0,
          naturalY,
          width,
          span.rows,
          0,
          0,
          budget.outWidth,
          span.outHeight,
        ]);
        naturalY += span.rows;
      }
      expect(naturalY).toBe(height);
      const last = pages.at(-1)!;
      expect(last.mediaBox).toEqual([0, 0, 595.28, 841.89]);
      expect(last.draws[1]!.d).toBeLessThan(841.89 - 2 * MARGIN_PT);
    },
  );

  it.each([
    ['白背景', [255, 255, 255], [13, 13, 13]],
    ['色付き背景', [253, 246, 227], [40, 40, 40]],
    ['ダークモード', [33, 33, 33], [236, 236, 236]],
  ] as const)('%s: 文字行の途中ではなく行間で改ページする', async (_, bg, fg) => {
    const width = 600;
    const height = 5000;
    // 1ページ791行。行30・行間13の周期では、固定位置（791行目）は文字行の途中にあたる。
    const text = textLines(30, 13, bg, fg);
    expect(planPdfSlices(width, height).sliceHeightSrc).toBe(791);
    expect(text.isText(791 - 1) && text.isText(791)).toBe(true);
    const recorded = recordPageCanvases(text.row);
    const built = buildPdfFromDrawable({} as CanvasImageSource, width, height, {
      jpegQuality: 0.82,
    });
    const pages = await inspectPdf(built.blob);

    expect(pages.length).toBe(built.pageCount);
    expect(recorded.draws.length).toBe(pages.length);
    let top = 0;
    for (const [index, call] of recorded.draws.entries()) {
      const [, sy, , rows] = call.args as [number, number, number, number];
      expect(sy).toBe(top);
      expect(rows).toBeLessThanOrEqual(791);
      const draw = pages[index]!.draws[1]!;
      expect(pages[index]!.mediaBox).toEqual([0, 0, 595.28, 841.89]);
      expect(Math.abs(draw.d - rows * (595.28 / width))).toBeLessThanOrEqual(0.006);
      if (index < pages.length - 1) {
        expect(rows).toBeGreaterThanOrEqual(791 - Math.floor(791 * 0.2));
        expect(text.isText(top + rows - 1)).toBe(false);
        expect(text.isText(top + rows)).toBe(false);
      }
      top += rows;
    }
    expect(top).toBe(height);
    expect(recorded.windows.length).toBe(pages.length - 1);
  });

  it('余白のない画像は従来の固定位置で分割する', async () => {
    const width = 600;
    const noise = (row: number, w: number) => {
      const data = new Uint8ClampedArray(w * 4);
      for (let x = 0; x < w; x += 1) {
        const v = (x * 31 + row * 17) % 7 < 2 ? 20 : 240;
        data.set([v, v, v, 255], x * 4);
      }
      return data;
    };
    const recorded = recordPageCanvases(noise);
    buildPdfFromDrawable({} as CanvasImageSource, width, 3000, { jpegQuality: 0.82 });
    expect(recorded.draws.map((call) => call.args[3])).toEqual([791, 791, 791, 627]);
  });
});

describe('i18n', () => {
  it('日英で同じキーが取れる', () => {
    expect(t('popup.full', 'ja')).toBe('全体');
    expect(t('popup.full', 'en')).toBe('Full page');
    expect(t('preview.saved', 'en', { size: '1.2 MB' })).toContain('1.2 MB');
  });
});

describe('save prefs defaults', () => {
  it('デフォルトは PDF / バランス / Downloads', () => {
    expect(DEFAULT_SAVE_PREFS).toMatchObject({
      format: 'pdf',
      preset: 'balanced',
      destinationMode: 'downloads',
    });
  });

  it('旧 storage（versionなし）は新デフォルトへ移行する', () => {
    const migrated = parseSavePrefs({
      destinationMode: 'ask',
      downloadsSubdir: 'MyScans',
    });
    expect(migrated.format).toBe('pdf');
    expect(migrated.preset).toBe('balanced');
    expect(migrated.destinationMode).toBe('downloads');
    expect(migrated.downloadsSubdir).toBe('MyScans');
  });
});

describe('region intersection', () => {
  it('ビューポート内の交差を src/dest に変換する', () => {
    const hit = intersectionInViewport(100, 200, 800, 600, {
      x: 150,
      y: 250,
      width: 400,
      height: 300,
    });
    expect(hit).toEqual({
      srcX: 50,
      srcY: 50,
      width: 400,
      height: 300,
      destX: 0,
      destY: 0,
    });
  });

  it('交差が無い場合は null', () => {
    expect(
      intersectionInViewport(0, 0, 100, 100, { x: 200, y: 200, width: 50, height: 50 }),
    ).toBeNull();
  });

  it('部分的な重なりを正しく計算する', () => {
    const hit = intersectionInViewport(0, 0, 100, 100, {
      x: 80,
      y: 90,
      width: 50,
      height: 40,
    });
    expect(hit).toEqual({
      srcX: 80,
      srcY: 90,
      width: 20,
      height: 10,
      destX: 0,
      destY: 0,
    });
  });
});
