import { i18nError } from '@/features/i18n/errors';
import { jsPDF } from 'jspdf';
import { QUALITY_PRESETS, type SavePrefs } from './constants';
import { buildDownloadFilename, loadSavePrefs } from './savePrefs';
import type { ExportFormat, QualityPreset } from './schema';

/** PDF仕様 / jsPDF の上限。これを超えると無言で切り詰められる */
export const PDF_MAX_DIMENSION_PT = 14_400;
/** 余裕を持たせた実効上限 */
export const PDF_SAFE_MAX_DIMENSION_PT = 14_000;

export interface ExportOptions {
  format: ExportFormat;
  preset: QualityPreset;
  fileName: string;
  savePrefs?: SavePrefs;
}

export interface PdfSlicePlan {
  pageWidthPt: number;
  scale: number;
  sliceHeightSrc: number;
  pageCount: number;
}

/** 長い画像を PDF 複数ページに割るための計算 */
export function planPdfSlices(
  sourceWidth: number,
  sourceHeight: number,
  maxDimensionPt = PDF_SAFE_MAX_DIMENSION_PT,
): PdfSlicePlan {
  const width = Math.max(1, sourceWidth);
  const height = Math.max(1, sourceHeight);
  const pageWidthPt = Math.min(width, maxDimensionPt);
  const scale = pageWidthPt / width;
  const sliceHeightSrc = Math.max(1, Math.floor(maxDimensionPt / scale));
  const pageCount = Math.max(1, Math.ceil(height / sliceHeightSrc));

  return {
    pageWidthPt,
    scale,
    sliceHeightSrc,
    pageCount,
  };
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
    const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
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

function createSliceCanvas(
  source: HTMLCanvasElement,
  sourceY: number,
  sliceHeight: number,
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = source.width;
  canvas.height = sliceHeight;
  const context = canvas.getContext('2d');
  if (context === null) {
    throw i18nError('error.canvas');
  }
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(
    source,
    0,
    sourceY,
    source.width,
    sliceHeight,
    0,
    0,
    source.width,
    sliceHeight,
  );
  return canvas;
}

/** 長いキャプチャを複数ページの PDF に変換（14400pt 制限対策） */
export function buildPdfFromCanvas(source: HTMLCanvasElement, jpegQuality: number): Blob {
  const plan = planPdfSlices(source.width, source.height);
  let pdf: jsPDF | null = null;

  for (let pageIndex = 0; pageIndex < plan.pageCount; pageIndex += 1) {
    const sourceY = pageIndex * plan.sliceHeightSrc;
    const sliceHeightSrc = Math.min(plan.sliceHeightSrc, source.height - sourceY);
    const pageHeightPt = Math.max(1, sliceHeightSrc * plan.scale);
    const sliceCanvas = createSliceCanvas(source, sourceY, sliceHeightSrc);
    const dataUrl = sliceCanvas.toDataURL('image/jpeg', jpegQuality);

    if (pdf === null) {
      pdf = new jsPDF({
        orientation: plan.pageWidthPt >= pageHeightPt ? 'landscape' : 'portrait',
        unit: 'pt',
        format: [plan.pageWidthPt, pageHeightPt],
        compress: true,
      });
    } else {
      pdf.addPage([plan.pageWidthPt, pageHeightPt], plan.pageWidthPt >= pageHeightPt ? 'l' : 'p');
    }

    pdf.addImage(dataUrl, 'JPEG', 0, 0, plan.pageWidthPt, pageHeightPt, undefined, 'FAST');
  }

  if (pdf === null) {
    throw i18nError('error.pdfCreate');
  }

  return pdf.output('blob');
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
  await writable.write(blob);
  await writable.close();
}

async function saveWithDownloads(
  blob: Blob,
  fileName: string,
  saveAs: boolean,
  subdir: string,
): Promise<void> {
  const objectUrl = URL.createObjectURL(blob);
  try {
    await browser.downloads.download({
      url: objectUrl,
      filename: buildDownloadFilename(fileName, subdir),
      saveAs,
      conflictAction: 'uniquify',
    });
  } finally {
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
  }
}

async function saveBlob(blob: Blob, fileName: string, mime: string, prefs: SavePrefs): Promise<void> {
  if (prefs.destinationMode === 'ask') {
    try {
      await saveWithFilePicker(blob, fileName, mime);
      return;
    } catch (error: unknown) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw i18nError('error.saveCancelled');
      }
      await saveWithDownloads(blob, fileName, true, prefs.downloadsSubdir);
      return;
    }
  }

  await saveWithDownloads(blob, fileName, false, prefs.downloadsSubdir);
}

export async function exportCapture(
  sourceDataUrl: string,
  options: ExportOptions,
): Promise<{ byteLength: number }> {
  const rendered = await renderForExport(sourceDataUrl, options.preset);
  const jpegQuality = QUALITY_PRESETS[options.preset].jpegQuality;
  const prefs = options.savePrefs ?? (await loadSavePrefs());

  if (options.format === 'pdf') {
    const blob = buildPdfFromCanvas(rendered.canvas, jpegQuality);
    const name = ensureExtension(options.fileName, 'pdf');
    await saveBlob(blob, name, 'application/pdf', prefs);
    return { byteLength: blob.size };
  }

  const mime = options.format === 'png' ? 'image/png' : 'image/jpeg';
  const quality = options.format === 'jpeg' ? jpegQuality : undefined;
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
