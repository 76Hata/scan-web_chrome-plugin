import { describe, expect, it } from 'vitest';
import { A4_PORTRAIT_PT } from '../src/features/capture/exportCapture';
import {
  PDF_HEADER_FONT_PT,
  PDF_HEADER_INSET_PT,
  fitHeaderTitle,
  headerTitleMaxWidth,
  pageNumberLabel,
  pdfHeaderBand,
} from '../src/features/capture/pdfHeader';

const charWidth = (text: string) => text.length * 8;

describe('PDF header layout', () => {
  it('ページ番号は現在／総ページの全角スラッシュ表記にする', () => {
    expect(pageNumberLabel(1, 35)).toBe('1／35');
    expect(pageNumberLabel(12, 12)).toBe('12／12');
  });

  it('短いタイトルはそのまま残し、長いタイトルはページ番号と重ならない幅で省略する', () => {
    expect(fitHeaderTitle('短い題', 200, charWidth)).toBe('短い題');
    const long = 'あ'.repeat(80);
    const fitted = fitHeaderTitle(long, 80, charWidth);
    expect(fitted.endsWith('…')).toBe(true);
    expect(fitted.length).toBeLessThan(long.length);
    expect(charWidth(fitted)).toBeLessThanOrEqual(80);
    expect(fitHeaderTitle(long, 4, charWidth)).toBe('');
  });

  it('タイトル幅は左右の余白とページ番号と間隔を除いた残りにする', () => {
    const label = pageNumberLabel(1, 35);
    const max = headerTitleMaxWidth(A4_PORTRAIT_PT.width, charWidth(label));
    expect(max).toBe(A4_PORTRAIT_PT.width - PDF_HEADER_INSET_PT * 3 - charWidth(label));
    expect(max).toBeGreaterThan(0);
  });

  it('ヘッダー帯は上余白の内側に収まり、撮影画像の開始位置より上にある', () => {
    const band = pdfHeaderBand(A4_PORTRAIT_PT);
    expect(band.topPt).toBe(0);
    expect(band.heightPt).toBe(A4_PORTRAIT_PT.marginY);
    expect(band.topPt + band.heightPt).toBeLessThanOrEqual(A4_PORTRAIT_PT.marginY);
    expect(band.baselinePt).toBeGreaterThan(PDF_HEADER_FONT_PT);
    expect(band.baselinePt).toBeLessThan(A4_PORTRAIT_PT.marginY);
    expect(band.fontPt).toBe(PDF_HEADER_FONT_PT);
  });
});
