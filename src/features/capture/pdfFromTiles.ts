import type { jsPDF } from 'jspdf';
import { QUALITY_PRESETS } from './constants';
import { A4_PORTRAIT_PT, addPdfPage, planPdfSlices, type PdfPaper } from './exportCapture';
import { drawPdfHeader } from './pdfHeader';
import { breakWindow, chooseBreak, fixedPageRows, type BreakWindow } from './pageBreaks';
import type { QualityPreset } from './schema';

export const pdfTileFailureMessages = {
  capture_incomplete: '撮影結果が不完全です。',
  invalid_tiles: '分割PNGの連番、寸法、または一時保存データを確認できません。',
  tile_decode_failed: '一時保存した分割PNGを読み込めませんでした。',
  pdf_encode_failed: 'PDFへの変換に失敗しました。',
} as const;

export type PdfFailure = keyof typeof pdfTileFailureMessages;

export type PdfTile = {
  index: number;
  width: number;
  height: number;
  storageKey?: string;
  bytes?: number;
  error?: boolean;
};

export type PdfPageSpan = {
  top: number;
  height: number;
  /** Height of the page image; it spans the paper width from the top margin. */
  imageHeightPt: number;
};

export type PdfTilePlan = {
  width: number;
  height: number;
  /** Points per source pixel. */
  scale: number;
  pageWidthPt: number;
  pageHeightPt: number;
  /** Distance from the top edge of the paper to the top of the page image. */
  marginTopPt: number;
  /** Height available to the page image between the top and bottom margins. */
  contentHeightPt: number;
  /** Source rows of a full page: the most rows that fit the content height at the paper width. */
  pageRows: number;
  pages: PdfPageSpan[];
  tiles: { key: string; top: number; height: number; bytes: number | undefined }[];
};

/** Rows of a stored tile that fall inside a PDF page, in source pixels. */
export type TilePageSlice = {
  key: string;
  bytes: number | undefined;
  tileTop: number;
  srcY: number;
  srcH: number;
  destY: number;
};

/**
 * Contiguous page spans over the stacked tiles, laid out at the paper width between the top
 * and bottom margins of one paper size (A4 portrait with 10mm margins by default), each ending
 * at its fixed break. Every source row appears on exactly one page. {@link findTilePageBreaks}
 * moves the breaks to blank bands.
 */
export function planPdfFromTiles(
  complete: boolean,
  tiles: readonly PdfTile[],
  paper: PdfPaper = A4_PORTRAIT_PT,
): PdfTilePlan | { reason: PdfFailure } {
  if (!complete) return { reason: 'capture_incomplete' };
  const width = tiles[0]?.width ?? 0;
  if (!Number.isSafeInteger(width) || width <= 0) return { reason: 'invalid_tiles' };

  let height = 0;
  const inputs: PdfTilePlan['tiles'] = [];
  const keys = new Set<string>();
  for (const [index, tile] of tiles.entries()) {
    if (
      tile.index !== index ||
      tile.error ||
      tile.width !== width ||
      !Number.isSafeInteger(tile.height) ||
      tile.height <= 0 ||
      !tile.storageKey ||
      keys.has(tile.storageKey)
    ) {
      return { reason: 'invalid_tiles' };
    }
    keys.add(tile.storageKey);
    inputs.push({
      key: tile.storageKey,
      top: height,
      height: tile.height,
      bytes: tile.bytes,
    });
    height += tile.height;
  }
  if (height <= 0) return { reason: 'invalid_tiles' };

  const slices = planPdfSlices(width, height, paper);
  return {
    width,
    height,
    scale: slices.scale,
    pageWidthPt: slices.pageWidthPt,
    pageHeightPt: slices.pageHeightPt,
    marginTopPt: slices.marginTopPt,
    contentHeightPt: slices.contentHeightPt,
    pageRows: slices.sliceHeightSrc,
    pages: fixedPageRows(height, slices.sliceHeightSrc).map((rows) =>
      pageSpan(rows.top, rows.height, slices.scale, slices.contentHeightPt),
    ),
    tiles: inputs,
  };
}

function pageSpan(
  top: number,
  height: number,
  scale: number,
  contentHeightPt: number,
): PdfPageSpan {
  return { top, height, imageHeightPt: Math.min(contentHeightPt, height * scale) };
}

/** Which tile rows feed a page (or any run of rows), without decoding pixels. */
export function tileSlicesForPage(
  plan: PdfTilePlan,
  page: Pick<PdfPageSpan, 'top' | 'height'>,
): TilePageSlice[] {
  const pageBottom = page.top + page.height;
  const slices: TilePageSlice[] = [];
  for (const tile of plan.tiles) {
    const tileBottom = tile.top + tile.height;
    const top = Math.max(page.top, tile.top);
    const bottom = Math.min(pageBottom, tileBottom);
    if (bottom <= top) continue;
    slices.push({
      key: tile.key,
      bytes: tile.bytes,
      tileTop: tile.top,
      srcY: top - tile.top,
      srcH: bottom - top,
      destY: top - page.top,
    });
  }
  return slices;
}

/** Rows of a page canvas, in output pixels. */
export type ScaledRows = { destTop: number; destHeight: number };

/** Height of a page canvas at the quality scale. */
export function pageOutputHeight(page: PdfPageSpan, scale: number): number {
  return Math.max(1, Math.round(page.height * scale));
}

/**
 * Output rows that a tile slice occupies on its page canvas. Both edges are rounded and the
 * height is their difference, so the bottom edge of one slice is the top edge of the next:
 * rounding the top and the height separately would leave a blank row or draw one row twice
 * wherever the scaled slice height is not a whole number. A slice that shrinks below one row
 * gets height 0 and is not drawn.
 */
export function scaledSliceRows(slice: TilePageSlice, scale: number): ScaledRows {
  const destTop = Math.round(slice.destY * scale);
  const destBottom = Math.round((slice.destY + slice.srcH) * scale);
  return { destTop, destHeight: destBottom - destTop };
}

function applyGrayscale(context: OffscreenCanvasRenderingContext2D, width: number, height: number) {
  const image = context.getImageData(0, 0, width, height);
  const data = image.data;
  for (let i = 0; i < data.length; i += 4) {
    const gray = Math.round(0.299 * data[i]! + 0.587 * data[i + 1]! + 0.114 * data[i + 2]!);
    data[i] = gray;
    data[i + 1] = gray;
    data[i + 2] = gray;
  }
  context.putImageData(image, 0, 0);
}

/** Decodes OPFS tiles one at a time and keeps the last one for the next slice that reads it. */
function heldTiles(read: (key: string) => Promise<Blob>) {
  // `as` keeps the declared type: a plain `= null` narrows the later reads to null.
  let held = null as { key: string; bitmap: ImageBitmap } | null;
  return {
    async bitmap(slice: TilePageSlice): Promise<ImageBitmap | PdfFailure> {
      let current = held;
      if (current?.key !== slice.key) {
        current?.bitmap.close();
        held = null;
        try {
          const blob = await read(slice.key);
          if (!blob.size || (slice.bytes !== undefined && blob.size !== slice.bytes)) {
            return 'invalid_tiles';
          }
          current = { key: slice.key, bitmap: await createImageBitmap(blob) };
          held = current;
        } catch {
          return 'tile_decode_failed';
        }
      }
      return current.bitmap.height < slice.srcY + slice.srcH ? 'invalid_tiles' : current.bitmap;
    },
    close() {
      held?.bitmap.close();
      held = null;
    },
  };
}

/** RGBA pixels of the source rows of a break window, through a canvas of the window's size. */
async function windowPixels(
  plan: PdfTilePlan,
  window: BreakWindow,
  tiles: ReturnType<typeof heldTiles>,
): Promise<Uint8ClampedArray | PdfFailure> {
  const canvas = new OffscreenCanvas(plan.width, window.rows);
  try {
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return 'pdf_encode_failed';
    for (const slice of tileSlicesForPage(plan, { top: window.top, height: window.rows })) {
      const bitmap = await tiles.bitmap(slice);
      if (typeof bitmap === 'string') return bitmap;
      context.drawImage(
        bitmap,
        0,
        slice.srcY,
        plan.width,
        slice.srcH,
        0,
        slice.destY,
        plan.width,
        slice.srcH,
      );
    }
    return context.getImageData(0, 0, plan.width, window.rows).data;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * The plan with each page ending at a blank band of rows near its fixed break when there is one
 * (see pageBreaks.ts). Reads only the rows around each fixed break, in increasing row order, so
 * each tile is decoded at most once and only one is held at a time.
 */
export async function findTilePageBreaks(
  plan: PdfTilePlan,
  read: (key: string) => Promise<Blob>,
): Promise<PdfTilePlan | { reason: PdfFailure }> {
  const tiles = heldTiles(read);
  try {
    const pages: PdfPageSpan[] = [];
    for (let top = 0; top < plan.height;) {
      const window = breakWindow(top, plan.pageRows, plan.height);
      let bottom = plan.height;
      if (window) {
        const pixels = await windowPixels(plan, window, tiles);
        if (typeof pixels === 'string') return { reason: pixels };
        bottom = chooseBreak(pixels, plan.width, window);
      }
      pages.push(pageSpan(top, bottom - top, plan.scale, plan.contentHeightPt));
      top = bottom;
    }
    return { ...plan, pages };
  } finally {
    tiles.close();
  }
}

/**
 * Builds a multi-page PDF by drawing each page canvas from the OPFS tiles it covers, after
 * moving the page breaks with {@link findTilePageBreaks}. At most one decoded tile is held:
 * pages are drawn top to bottom, so a tile that spans several pages is decoded once and closed
 * when the next tile is needed. Callers keep the original split PNGs.
 */
export async function renderPdfFromTiles(
  plan: PdfTilePlan,
  read: (key: string) => Promise<Blob>,
  preset: QualityPreset,
  title = '',
): Promise<{ pdf: Blob; pages: number; coveredRows: number } | { reason: PdfFailure }> {
  const settings = QUALITY_PRESETS[preset];
  let pdf: jsPDF | null = null;
  let coveredRows = 0;
  const tiles = heldTiles(read);
  try {
    const paged = await findTilePageBreaks(plan, read);
    if ('reason' in paged) return paged;
    for (const [index, page] of paged.pages.entries()) {
      const outWidth = Math.max(1, Math.round(paged.width * settings.scale));
      const outHeight = pageOutputHeight(page, settings.scale);
      const canvas = new OffscreenCanvas(outWidth, outHeight);
      const context = canvas.getContext('2d');
      if (!context) return { reason: 'pdf_encode_failed' };
      try {
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, outWidth, outHeight);
        for (const slice of tileSlicesForPage(paged, page)) {
          const bitmap = await tiles.bitmap(slice);
          if (typeof bitmap === 'string') return { reason: bitmap };
          const rows = scaledSliceRows(slice, settings.scale);
          if (rows.destHeight > 0) {
            context.drawImage(
              bitmap,
              0,
              slice.srcY,
              paged.width,
              slice.srcH,
              0,
              rows.destTop,
              outWidth,
              rows.destHeight,
            );
          }
        }
        if (settings.grayscale) applyGrayscale(context, outWidth, outHeight);
        const jpeg = await canvas.convertToBlob({
          type: 'image/jpeg',
          quality: settings.jpegQuality,
        });
        const dataUrl = await blobToDataUrl(jpeg);
        pdf = addPdfPage(pdf, paged.pageWidthPt, paged.pageHeightPt);
        drawPdfHeader(pdf, title, index + 1, paged.pages.length, {
          width: paged.pageWidthPt,
          height: paged.pageHeightPt,
          marginY: paged.marginTopPt,
        });
        pdf.addImage(
          dataUrl,
          'JPEG',
          0,
          paged.marginTopPt,
          paged.pageWidthPt,
          page.imageHeightPt,
          undefined,
          'FAST',
        );
        coveredRows += page.height;
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
    }
    if (!pdf) return { reason: 'pdf_encode_failed' };
    const blob = pdf.output('blob');
    return blob.size
      ? { pdf: blob, pages: paged.pages.length, coveredRows }
      : { reason: 'pdf_encode_failed' };
  } catch {
    return { reason: 'pdf_encode_failed' };
  } finally {
    tiles.close();
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('data_url_failed'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('data_url_failed'));
    reader.readAsDataURL(blob);
  });
}
