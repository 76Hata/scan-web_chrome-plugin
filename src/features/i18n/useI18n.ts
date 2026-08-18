import { useEffect, useState } from 'react';
import { loadLocale, saveLocale } from './localeStore';
import { LOCALE_STORAGE_KEY, t, type Locale, type MessageKey } from './messages';

export function useI18n() {
  const [locale, setLocaleState] = useState<Locale>('en');
  const [ready, setReady] = useState(false);

  useEffect(() => {
    void loadLocale().then((next) => {
      setLocaleState(next);
      setReady(true);
    });

    const onChanged = (changes: { [key: string]: { newValue?: unknown } }, area: string): void => {
      if (area !== 'local') {
        return;
      }
      const change = changes[LOCALE_STORAGE_KEY];
      if (change?.newValue === 'ja' || change?.newValue === 'en') {
        setLocaleState(change.newValue);
      }
    };

    browser.storage.onChanged.addListener(onChanged);
    return () => browser.storage.onChanged.removeListener(onChanged);
  }, []);

  const setLocale = async (next: Locale): Promise<void> => {
    setLocaleState(next);
    await saveLocale(next);
  };

  return {
    locale,
    ready,
    setLocale,
    t: (key: MessageKey, vars?: Record<string, string | number>) => t(key, locale, vars),
  };
}
