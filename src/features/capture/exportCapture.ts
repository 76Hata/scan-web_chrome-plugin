import { i18nError } from '@/features/i18n/errors';
import { jsPDF } from 'jspdf';
import { QUALITY_PRESETS, type SavePrefs } from './constants';
import { fixedPageRows, planPageRows, type BreakWindow, type PageRows } from './pageBreaks';
import { drawPdfHeader } from './pdfHeader';
import { buildDownloadFilename, loadSavePrefs } from './savePrefs';
import type { ExportFormat, QualityPreset } from './schema';

/** PDF の用紙寸法と上下の余白（pt）。画像は左右の余白なしで用紙幅いっぱいに置く。 */
export type PdfPaper = {
  readonly width: number;
  readonly height: number;
  /** 上下それぞれの余白。画像は上端からこの距離に置き、下端からもこの距離以上空ける。 */
  readonly marginY: number;
};

/** 10mm（pt）。 */
export const PDF_MARGIN_Y_PT = (10 * 72) / 25.4;

/** A4 縦（210×297mm、jsPDF の 'a4' と同じ値）。上下に 10mm の余白、内容の高さは 277mm。 */
export const A4_PORTRAIT_PT: PdfPaper = { width: 595.28, height: 841.89, marginY: PDF_MARGIN_Y_PT };

export interface ExportOptions {
  format: ExportFormat;
  preset: QualityPreset;
  fileName: string;
  savePrefs?: SavePrefs;
  /** Tab title captured with the image. Printed in the PDF header. */
  title?: string;
}

export interface PdfSlicePlan {
  /** 用紙の幅。画像はこの幅いっぱいに置く。 */
  pageWidthPt: number;
  /** 用紙の高さ。全ページ共通。 */
  pageHeightPt: number;
  /** 用紙の上端から画像の上端まで。 */
  marginTopPt: number;
  /** 画像を置ける高さ（用紙の高さから上下の余白を除いた高さ）。 */
  contentHeightPt: number;
  /** ソース1画素あたりの pt。 */
  scale: number;
  /** 1ページに載せるソースの行数（最終ページは残りの行数）。内容の高さに収まる最大の行数。 */
  sliceHeightSrc: number;
  pageCount: number;
}

export type PdfPageCanvasSpan = {
  /** First source row of the page (natural pixels). */
  top: number;
  /** Source rows on the page. */
  rows: number;
  /** Rows of the page in the scaled export raster. */
  outHeight: number;
};

/** Page canvases for a scaled export, with a peak-pixel budget vs a full-height canvas. */
export type PdfPageCanvasBudget = {
  outWidth: number;
  outHeight: number;
  pageWidthPt: number;
  pageHeightPt: number;
  /** Distance from the top edge of the paper to the top of the page image. */
  marginTopPt: number;
  /** Height available to the page image between the top and bottom margins. */
  contentHeightPt: number;
  /** Points per source pixel. */
  scale: number;
  pages: PdfPageCanvasSpan[];
  peakPagePixels: number;
  fullExportPixels: number;
};

/**
 * 画像を用紙幅に合わせて縦横比のまま拡縮し、上下の余白を除いた内容の高さに収まる行数ごとに
 * 改ページする計算。1ページの行数は「行数 × scale ≤ 内容の高さ」を満たす最大の整数。
 */
export function planPdfSlices(
  sourceWidth: number,
  sourceHeight: number,
  paper: PdfPaper = A4_PORTRAIT_PT,
): PdfSlicePlan {
  const width = Math.max(1, sourceWidth);
  const height = Math.max(1, sourceHeight);
  const scale = paper.width / width;
  const contentHeightPt = paper.height - 2 * paper.marginY;
  const sliceHeightSrc = Math.max(1, Math.floor((contentHeightPt * width) / paper.width));
  const pageCount = Math.max(1, Math.ceil(height / sliceHeightSrc));

  return {
    pageWidthPt: paper.width,
    pageHeightPt: paper.height,
    marginTopPt: paper.marginY,
    contentHeightPt,
    scale,
    sliceHeightSrc,
    pageCount,
  };
}

/**
 * Plans page-sized PDF canvases for a natural-size source after quality scaling. `pages` are
 * the source rows of each page (fixed breaks when omitted). A page's rows in the scaled raster
 * run between its rounded top and bottom edges, so consecutive pages share their edge.
 * Peak page pixels stay at most one page; fullExportPixels is the avoided full-height canvas.
 */
export function planPdfPageCanvases(
  naturalWidth: number,
  naturalHeight: number,
  qualityScale = 1,
  pages?: readonly PageRows[],
): PdfPageCanvasBudget {
  const width = Math.max(1, naturalWidth);
  const height = Math.max(1, naturalHeight);
  const outWidth = Math.max(1, Math.round(width * qualityScale));
  const outHeight = Math.max(1, Math.round(height * qualityScale));
  const plan = planPdfSlices(width, height);
  const yScale = outHeight / height;
  const spans: PdfPageCanvasSpan[] = [];
  let peakPagePixels = 0;
  for (const page of pages ?? fixedPageRows(height, plan.sliceHeightSrc)) {
    const outTop = Math.round(page.top * yScale);
    const outBottom = Math.round((page.top + page.height) * yScale);
    spans.push({ top: page.top, rows: page.height, outHeight: outBottom - outTop });
    peakPagePixels = Math.max(peakPagePixels, outWidth * Math.max(1, outBottom - outTop));
  }
  return {
    outWidth,
    outHeight,
    pageWidthPt: plan.pageWidthPt,
    pageHeightPt: plan.pageHeightPt,
    marginTopPt: plan.marginTopPt,
    contentHeightPt: plan.contentHeightPt,
    scale: plan.scale,
    pages: spans,
    peakPagePixels,
    fullExportPixels: outWidth * outHeight,
  };
}

/** RGBA pixels of the source rows of a break window, through a canvas of the window's size. */
function readSourceRows(source: CanvasImageSource, width: number, window: BreakWindow) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = window.rows;
  try {
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (context === null) {
      throw i18nError('error.canvas');
    }
    context.drawImage(source, 0, window.top, width, window.rows, 0, 0, width, window.rows);
    return context.getImageData(0, 0, width, window.rows).data;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function loadHtmlImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(i18nError('error.imageLoad'));
    image.src = dataUrl;
  });
}

async function renderForExport(
  sourceDataUrl: string,
  preset: QualityPreset,
): Promise<{ canvas: HTMLCanvasElement }> {
  const settings = QUALITY_PRESETS[preset];
  const image = await loadHtmlImage(sourceDataUrl);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.naturalWidth * settings.scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * settings.scale));

  const context = canvas.getContext('2d');
  if (context === null) {
    throw i18nError('error.canvas');
  }

  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);

  if (settings.grayscale) {
    applyGrayscale(context, canvas.width, canvas.height);
  }

  return { canvas };
}

function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob === null) {
          reject(i18nError('error.imageCreate'));
          return;
        }
        resolve(blob);
      },
      mime,
      quality,
    );
  });
}

function ensureExtension(fileName: string, extension: string): string {
  const cleaned = fileName.replace(/\.(png|jpe?g|pdf)$/i, '');
  return `${cleaned}.${extension}`;
}

export type PdfFromDrawableResult = {
  blob: Blob;
  pageCount: number;
  coveredRows: number;
  peakPagePixels: number;
  fullExportPixels: number;
};

export function applyGrayscale(
  context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  width: number,
  height: number,
): void {
  const imageData = context.getImageData(0, 0, width, height);
  const data = imageData.data;
  for (let i = 0; i < data.length; i += 4) {
    const gray = Math.round(
      0.299 * (data[i] ?? 0) + 0.587 * (data[i + 1] ?? 0) + 0.114 * (data[i + 2] ?? 0),
    );
    data[i] = gray;
    data[i + 1] = gray;
    data[i + 2] = gray;
  }
  context.putImageData(imageData, 0, 0);
}

/**
 * Builds an A4 portrait PDF by drawing one page-sized canvas at a time from the source image.
 * Pages end at a blank band of rows near the bottom of the content area when there is one (see
 * pageBreaks.ts), reading only the rows around each break. Each page image spans the paper
 * width at the source aspect ratio, starting at the top margin and ending at or above the bottom
 * margin; the last page keeps the A4 box and leaves the area below its rows blank. Does not
 * allocate a full-height export canvas.
 */
export function buildPdfFromDrawable(
  source: CanvasImageSource,
  naturalWidth: number,
  naturalHeight: number,
  options: { jpegQuality: number; qualityScale?: number; grayscale?: boolean; title?: string },
): PdfFromDrawableResult {
  const qualityScale = options.qualityScale ?? 1;
  const width = Math.max(1, naturalWidth);
  const height = Math.max(1, naturalHeight);
  const rows = planPageRows(height, planPdfSlices(width, height).sliceHeightSrc, width, (window) =>
    readSourceRows(source, width, window),
  );
  const budget = planPdfPageCanvases(width, height, qualityScale, rows);
  let pdf: jsPDF | null = null;
  let coveredRows = 0;
  const title = options.title ?? '';
  const pageCount = budget.pages.length;

  for (const [index, page] of budget.pages.entries()) {
    const canvas = document.createElement('canvas');
    canvas.width = budget.outWidth;
    canvas.height = Math.max(1, page.outHeight);
    try {
      const context = canvas.getContext('2d');
      if (context === null) {
        throw i18nError('error.canvas');
      }
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(source, 0, page.top, width, page.rows, 0, 0, canvas.width, canvas.height);
      if (options.grayscale) {
        applyGrayscale(context, canvas.width, canvas.height);
      }
      const dataUrl = canvas.toDataURL('image/jpeg', options.jpegQuality);
      const imageHeightPt = Math.min(budget.contentHeightPt, page.rows * budget.scale);
      pdf = addPdfPage(pdf, budget.pageWidthPt, budget.pageHeightPt);
      drawPdfHeader(pdf, title, index + 1, pageCount, {
        width: budget.pageWidthPt,
        height: budget.pageHeightPt,
        marginY: budget.marginTopPt,
      });
      pdf.addImage(
        dataUrl,
        'JPEG',
        0,
        budget.marginTopPt,
        budget.pageWidthPt,
        imageHeightPt,
        undefined,
        'FAST',
      );
      coveredRows += page.outHeight;
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  if (pdf === null) {
    throw i18nError('error.pdfCreate');
  }

  return {
    blob: pdf.output('blob'),
    pageCount: budget.pages.length,
    coveredRows,
    peakPagePixels: budget.peakPagePixels,
    fullExportPixels: budget.fullExportPixels,
  };
}

/** Starts the document with a portrait page of the given paper size, or appends one. */
export function addPdfPage(pdf: jsPDF | null, widthPt: number, heightPt: number): jsPDF {
  if (pdf === null) {
    return new jsPDF({
      orientation: 'portrait',
      unit: 'pt',
      format: [widthPt, heightPt],
      compress: true,
    });
  }
  pdf.addPage([widthPt, heightPt], 'portrait');
  return pdf;
}

/** Page-sliced PDF from an already-rendered canvas (no second full-height copy). */
export function buildPdfFromCanvas(source: HTMLCanvasElement, jpegQuality: number): Blob {
  return buildPdfFromDrawable(source, source.width, source.height, { jpegQuality }).blob;
}

async function saveWithFilePicker(blob: Blob, fileName: string, mime: string): Promise<void> {
  if (typeof window.showSaveFilePicker !== 'function') {
    throw i18nError('error.savePickerUnsupported');
  }

  const extension = fileName.includes('.') ? fileName.split('.').pop() : undefined;
  const handle = await window.showSaveFilePicker({
    suggestedName: fileName,
    types: [
      {
        description: 'Scan Web export',
        accept: {
          [mime]: extension !== undefined ? [`.${extension}`] : [],
        },
      },
    ],
  });
  const writable = await handle.createWritable();
  try {
    await writable.write(blob);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
}

async function saveWithDownloads(
  blob: Blob,
  fileName: string,
  saveAs: boolean,
  subdir: string,
  waitForDownload?: (id: number) => Promise<void>,
): Promise<void> {
  const objectUrl = URL.createObjectURL(blob);
  try {
    const id = await browser.downloads.download({
      url: objectUrl,
      filename: buildDownloadFilename(fileName, subdir),
      saveAs,
      conflictAction: 'uniquify',
    });
    await waitForDownload?.(id);
  } finally {
    if (waitForDownload) URL.revokeObjectURL(objectUrl);
    else setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
  }
}

export async function saveBlob(
  blob: Blob,
  fileName: string,
  mime: string,
  prefs: SavePrefs,
  waitForDownload?: (id: number) => Promise<void>,
): Promise<void> {
  if (prefs.destinationMode === 'ask') {
    try {
      await saveWithFilePicker(blob, fileName, mime);
      return;
    } catch (error: unknown) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw i18nError('error.saveCancelled');
      }
      await saveWithDownloads(blob, fileName, true, prefs.downloadsSubdir, waitForDownload);
      return;
    }
  }

  await saveWithDownloads(blob, fileName, false, prefs.downloadsSubdir, waitForDownload);
}

export async function exportCapture(
  sourceDataUrl: string,
  options: ExportOptions,
): Promise<{ byteLength: number; pdf?: Omit<PdfFromDrawableResult, 'blob'> }> {
  const prefs = options.savePrefs ?? (await loadSavePrefs());
  const settings = QUALITY_PRESETS[options.preset];

  if (options.format === 'pdf') {
    const image = await loadHtmlImage(sourceDataUrl);
    const built = buildPdfFromDrawable(image, image.naturalWidth, image.naturalHeight, {
      jpegQuality: settings.jpegQuality,
      qualityScale: settings.scale,
      grayscale: settings.grayscale,
      title: options.title ?? '',
    });
    const name = ensureExtension(options.fileName, 'pdf');
    await saveBlob(built.blob, name, 'application/pdf', prefs);
    return {
      byteLength: built.blob.size,
      pdf: {
        pageCount: built.pageCount,
        coveredRows: built.coveredRows,
        peakPagePixels: built.peakPagePixels,
        fullExportPixels: built.fullExportPixels,
      },
    };
  }

  const rendered = await renderForExport(sourceDataUrl, options.preset);
  const mime = options.format === 'png' ? 'image/png' : 'image/jpeg';
  const quality = options.format === 'jpeg' ? settings.jpegQuality : undefined;
  const blob = await canvasToBlob(rendered.canvas, mime, quality);
  const name = ensureExtension(options.fileName, options.format === 'png' ? 'png' : 'jpg');
  await saveBlob(blob, name, mime, prefs);
  return { byteLength: blob.size };
}

export function estimateLabel(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function buildDefaultFileName(title: string, mode: string): string {
  const safeTitle = title
    .replace(/[\\/:*?"<>|]+/g, '_')
    .trim()
    .slice(0, 40);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `scanweb_${mode}_${safeTitle || 'page'}_${stamp}`;
}
