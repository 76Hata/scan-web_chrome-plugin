import {
  SAVE_PREFS_STORAGE_KEY,
  type SaveDestinationMode,
  type SavePrefs,
} from './constants';

export type { SavePrefs, SaveDestinationMode };

const DEFAULT_SAVE_PREFS: SavePrefs = {
  destinationMode: 'ask',
  downloadsSubdir: 'ScanWeb',
};

export async function loadSavePrefs(): Promise<SavePrefs> {
  const result = await browser.storage.local.get(SAVE_PREFS_STORAGE_KEY);
  const raw = result[SAVE_PREFS_STORAGE_KEY];
  if (raw === undefined || typeof raw !== 'object' || raw === null) {
    return { ...DEFAULT_SAVE_PREFS };
  }

  const prefs = raw as Partial<SavePrefs>;
  const mode: SaveDestinationMode =
    prefs.destinationMode === 'downloads' ? 'downloads' : 'ask';
  const downloadsSubdir =
    typeof prefs.downloadsSubdir === 'string' ? prefs.downloadsSubdir.trim() : 'ScanWeb';

  return {
    destinationMode: mode,
    downloadsSubdir,
  };
}

export async function saveSavePrefs(prefs: SavePrefs): Promise<void> {
  await browser.storage.local.set({
    [SAVE_PREFS_STORAGE_KEY]: {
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
