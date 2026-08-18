import { CAPTURE_STORAGE_KEY } from './constants';
import { captureRecordSchema, type CaptureRecord } from './schema';

type CaptureStore = Record<string, CaptureRecord>;

async function readFromArea(area: 'session' | 'local'): Promise<CaptureStore> {
  const api = area === 'session' ? browser.storage.session : browser.storage.local;
  const result = await api.get(CAPTURE_STORAGE_KEY);
  const raw = result[CAPTURE_STORAGE_KEY];
  if (raw === undefined || typeof raw !== 'object' || raw === null) {
    return {};
  }

  const store: CaptureStore = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const parsed = captureRecordSchema.safeParse(value);
    if (parsed.success) {
      store[id] = parsed.data;
    }
  }
  return store;
}

export async function saveCapture(record: CaptureRecord): Promise<void> {
  try {
    const store = await readFromArea('session');
    store[record.id] = record;
    await browser.storage.session.set({ [CAPTURE_STORAGE_KEY]: store });
  } catch {
    const store = await readFromArea('local');
    store[record.id] = record;
    await browser.storage.local.set({ [CAPTURE_STORAGE_KEY]: store });
  }
}

export async function getCapture(id: string): Promise<CaptureRecord | null> {
  const sessionStore = await readFromArea('session');
  if (sessionStore[id] !== undefined) {
    return sessionStore[id];
  }
  const localStore = await readFromArea('local');
  return localStore[id] ?? null;
}
