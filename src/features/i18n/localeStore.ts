import {
  detectDefaultLocale,
  isLocale,
  LOCALE_STORAGE_KEY,
  type Locale,
} from './messages';

export async function loadLocale(): Promise<Locale> {
  const result = await browser.storage.local.get(LOCALE_STORAGE_KEY);
  const saved = result[LOCALE_STORAGE_KEY];
  if (isLocale(saved)) {
    return saved;
  }
  return detectDefaultLocale();
}

export async function saveLocale(locale: Locale): Promise<void> {
  await browser.storage.local.set({ [LOCALE_STORAGE_KEY]: locale });
}
