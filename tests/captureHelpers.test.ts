import { describe, expect, it } from 'vitest';
import { QUALITY_PRESETS } from '../src/features/capture/constants';
import {
  buildDefaultFileName,
  estimateLabel,
  PDF_SAFE_MAX_DIMENSION_PT,
  planPdfSlices,
} from '../src/features/capture/exportCapture';
import { t } from '../src/features/i18n/messages';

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

  it('長い画像は PDF の上限を超えないよう複数ページに分割する', () => {
    const plan = planPdfSlices(1200, 50_000);
    expect(plan.pageWidthPt).toBe(1200);
    expect(plan.pageCount).toBeGreaterThan(1);
    expect(plan.sliceHeightSrc * plan.scale).toBeLessThanOrEqual(PDF_SAFE_MAX_DIMENSION_PT);
    expect(plan.pageCount * plan.sliceHeightSrc).toBeGreaterThanOrEqual(50_000);
  });

  it('短い画像は1ページで足りる', () => {
    const plan = planPdfSlices(800, 1200);
    expect(plan.pageCount).toBe(1);
  });
});

describe('i18n', () => {
  it('日英で同じキーが取れる', () => {
    expect(t('popup.full', 'ja')).toBe('全体');
    expect(t('popup.full', 'en')).toBe('Full page');
    expect(t('preview.saved', 'en', { size: '1.2 MB' })).toContain('1.2 MB');
  });
});
