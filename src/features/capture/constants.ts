import type { ExportFormat, QualityPreset } from './schema';

/** OCR向けの既定値。AI取込とファイルサイズのバランス用。 */
export const QUALITY_PRESETS: Record<
  QualityPreset,
  {
    scale: number;
    jpegQuality: number;
    grayscale: boolean;
  }
> = {
  compact: {
    scale: 0.75,
    jpegQuality: 0.72,
    grayscale: true,
  },
  balanced: {
    scale: 1,
    jpegQuality: 0.82,
    grayscale: false,
  },
  ocr: {
    scale: 1.25,
    jpegQuality: 0.88,
    grayscale: true,
  },
};

export const CAPTURE_STORAGE_KEY = 'scanweb.captures';
export const LAST_URL_STORAGE_KEY = 'scanweb.lastUrl';
export const SAVE_PREFS_STORAGE_KEY = 'scanweb.savePrefs';
/** 保存設定のスキーマ版。上げると旧 storage を新デフォルトへ移行する。 */
export const SAVE_PREFS_VERSION = 2;

export type SaveDestinationMode = 'ask' | 'downloads';

export interface SavePrefs {
  version: number;
  format: ExportFormat;
  preset: QualityPreset;
  destinationMode: SaveDestinationMode;
  /** Downloads 配下のサブフォルダ（空なら直下） */
  downloadsSubdir: string;
}

export const DEFAULT_SAVE_PREFS: SavePrefs = {
  version: SAVE_PREFS_VERSION,
  format: 'pdf',
  preset: 'balanced',
  destinationMode: 'downloads',
  downloadsSubdir: 'ScanWeb',
};
