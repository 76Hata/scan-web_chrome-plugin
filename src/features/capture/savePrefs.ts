import {
  DEFAULT_SAVE_PREFS,
  SAVE_PREFS_STORAGE_KEY,
  SAVE_PREFS_VERSION,
  type SaveDestinationMode,
  type SavePrefs,
} from './constants';
import { exportFormatSchema, qualityPresetSchema } from './schema';

export type { SavePrefs, SaveDestinationMode };
export { DEFAULT_SAVE_PREFS };

export function parseSavePrefs(raw: unknown): SavePrefs {
  if (raw === undefined || typeof raw !== 'object' || raw === null) {
    return { ...DEFAULT_SAVE_PREFS };
  }

  const prefs = raw as Partial<SavePrefs> & { version?: unknown };
  const version = typeof prefs.version === 'number' ? prefs.version : 0;

  // 旧版（format 未保存・destination が ask など）は新デフォルトへ移行
  if (version < SAVE_PREFS_VERSION) {
    const downloadsSubdir =
      typeof prefs.downloadsSubdir === 'string' && prefs.downloadsSubdir.trim().length > 0
        ? prefs.downloadsSubdir.trim()
        : DEFAULT_SAVE_PREFS.downloadsSubdir;
    return {
      ...DEFAULT_SAVE_PREFS,
      downloadsSubdir,
    };
  }

  const formatParsed = exportFormatSchema.safeParse(prefs.format);
  const presetParsed = qualityPresetSchema.safeParse(prefs.preset);
  const mode: SaveDestinationMode = prefs.destinationMode === 'ask' ? 'ask' : 'downloads';
  const downloadsSubdir =
    typeof prefs.downloadsSubdir === 'string' ? prefs.downloadsSubdir.trim() : 'ScanWeb';

  return {
    version: SAVE_PREFS_VERSION,
    format: formatParsed.success ? formatParsed.data : DEFAULT_SAVE_PREFS.format,
    preset: presetParsed.success ? presetParsed.data : DEFAULT_SAVE_PREFS.preset,
    destinationMode: mode,
    downloadsSubdir:
      downloadsSubdir.length > 0 ? downloadsSubdir : DEFAULT_SAVE_PREFS.downloadsSubdir,
  };
}

export async function loadSavePrefs(): Promise<SavePrefs> {
  const result = await browser.storage.local.get(SAVE_PREFS_STORAGE_KEY);
  const prefs = parseSavePrefs(result[SAVE_PREFS_STORAGE_KEY]);

  // 移行後は即座に書き戻し、次回も新デフォルト／新スキーマを使う
  const raw = result[SAVE_PREFS_STORAGE_KEY];
  const rawVersion =
    raw !== undefined && typeof raw === 'object' && raw !== null && 'version' in raw
      ? (raw as { version?: unknown }).version
      : undefined;
  if (rawVersion !== SAVE_PREFS_VERSION) {
    await saveSavePrefs(prefs);
  }

  return prefs;
}

export async function saveSavePrefs(prefs: SavePrefs): Promise<void> {
  await browser.storage.local.set({
    [SAVE_PREFS_STORAGE_KEY]: {
      version: SAVE_PREFS_VERSION,
      format: prefs.format,
      preset: prefs.preset,
      destinationMode: prefs.destinationMode,
      downloadsSubdir: prefs.downloadsSubdir.trim(),
    },
  });
}

function sanitizeSubdir(subdir: string): string {
  return subdir
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .trim();
}

export function buildDownloadFilename(fileName: string, subdir: string): string {
  const cleanName = fileName.replace(/^[/\\]+/, '');
  const cleanSubdir = sanitizeSubdir(subdir);
  if (cleanSubdir.length === 0) {
    return cleanName;
  }
  return `${cleanSubdir}/${cleanName}`;
}
