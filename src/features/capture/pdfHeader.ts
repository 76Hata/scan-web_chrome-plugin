import type { jsPDF } from 'jspdf';
import { i18nError } from '@/features/i18n/errors';
import type { PdfPaper } from './exportCapture';

/** Header text size. It stays inside the 10mm top margin. */
export const PDF_HEADER_FONT_PT = 8;
/** Left and right inset of the header text, and the gap before the page number. */
export const PDF_HEADER_INSET_PT = 8;

const HEADER_SCALE = 2;
const HEADER_FONT = '"Segoe UI", "Hiragino Sans", "Noto Sans JP", sans-serif';

export type PdfHeaderBand = {
  topPt: number;
  heightPt: number;
  baselinePt: number;
  fontPt: number;
};

/** Current page and total pages, for example 1／35. */
export function pageNumberLabel(page: number, total: number): string {
  return `${page}／${total}`;
}

/** Width left for the title after the page number and the header insets. */
export function headerTitleMaxWidth(pageWidthPt: number, labelWidthPt: number): number {
  return Math.max(0, pageWidthPt - PDF_HEADER_INSET_PT * 3 - labelWidthPt);
}

/** Keeps `title` when it fits; otherwise cuts it and appends an ellipsis within `maxWidth`. */
export function fitHeaderTitle(
  title: string,
  maxWidth: number,
  widthOf: (text: string) => number,
): string {
  if (maxWidth <= 0) return '';
  if (widthOf(title) <= maxWidth) return title;
  const ellipsis = '…';
  if (widthOf(ellipsis) > maxWidth) return '';
  let end = title.length;
  while (end > 0 && widthOf(title.slice(0, end) + ellipsis) > maxWidth) end -= 1;
  return end === 0 ? ellipsis : title.slice(0, end) + ellipsis;
}

/** The header occupies the top margin and ends where the page image starts. */
export function pdfHeaderBand(paper: PdfPaper): PdfHeaderBand {
  return {
    topPt: 0,
    heightPt: paper.marginY,
    baselinePt: paper.marginY / 2 + PDF_HEADER_FONT_PT * 0.35,
    fontPt: PDF_HEADER_FONT_PT,
  };
}

/**
 * Draws the capture title on the left and the page number on the right, inside the top
 * margin. The image is a raster of the header band so Japanese titles use the page fonts.
 */
export function drawPdfHeader(
  pdf: jsPDF,
  title: string,
  page: number,
  total: number,
  paper: PdfPaper,
): void {
  const band = pdfHeaderBand(paper);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(paper.width * HEADER_SCALE));
  canvas.height = Math.max(1, Math.round(band.heightPt * HEADER_SCALE));
  try {
    const context = canvas.getContext('2d');
    if (context === null) throw i18nError('error.pdfCreate');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#111111';
    context.font = `${band.fontPt * HEADER_SCALE}px ${HEADER_FONT}`;
    context.textBaseline = 'alphabetic';
    const label = pageNumberLabel(page, total);
    const labelWidth = context.measureText(label).width;
    const maxTitle = headerTitleMaxWidth(paper.width, labelWidth / HEADER_SCALE) * HEADER_SCALE;
    const shown = fitHeaderTitle(title, maxTitle, (text) => context.measureText(text).width);
    const baseline = band.baselinePt * HEADER_SCALE;
    context.textAlign = 'left';
    context.fillText(shown, PDF_HEADER_INSET_PT * HEADER_SCALE, baseline);
    context.textAlign = 'right';
    context.fillText(label, canvas.width - PDF_HEADER_INSET_PT * HEADER_SCALE, baseline);
    pdf.addImage(
      canvas.toDataURL('image/png'),
      'PNG',
      0,
      band.topPt,
      paper.width,
      band.heightPt,
      undefined,
      'FAST',
    );
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
