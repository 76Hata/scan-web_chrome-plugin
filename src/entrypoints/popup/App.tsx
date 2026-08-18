import { useEffect, useState } from 'react';
import { LAST_URL_STORAGE_KEY } from '@/features/capture/constants';
import { parseI18nErrorKey } from '@/features/i18n/errors';
import { useI18n } from '@/features/i18n/useI18n';
import type { Locale } from '@/features/i18n/messages';

type BusyState = 'idle' | 'opening' | 'full' | 'region';

export function App() {
  const { locale, ready, setLocale, t } = useI18n();
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState<BusyState>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void browser.storage.local.get(LAST_URL_STORAGE_KEY).then((result) => {
      const saved = result[LAST_URL_STORAGE_KEY];
      if (typeof saved === 'string') {
        setUrl(saved);
      }
    });
  }, []);

  const run = async (type: 'OPEN_URL' | 'CAPTURE_FULL' | 'CAPTURE_REGION'): Promise<void> => {
    setError(null);
    setMessage(null);

    try {
      if (type === 'OPEN_URL') {
        setBusy('opening');
        await browser.runtime.sendMessage({ type, url });
        setMessage(t('popup.opened'));
        return;
      }

      if (type === 'CAPTURE_FULL') {
        setBusy('full');
        setMessage(t('popup.capturingFull'));
        await browser.runtime.sendMessage({ type });
        window.close();
        return;
      }

      setBusy('region');
      setMessage(t('popup.selectRegionHint'));
      await browser.runtime.sendMessage({ type });
      window.close();
    } catch (unknownError: unknown) {
      if (unknownError instanceof Error) {
        const key = parseI18nErrorKey(unknownError.message);
        setError(key !== null ? t(key) : unknownError.message);
      } else {
        setError(t('popup.failed'));
      }
    } finally {
      setBusy('idle');
    }
  };

  const disabled = busy !== 'idle' || !ready;

  return (
    <main className="app">
      <header className="header">
        <div className="header-row">
          <h1>{t('app.name')}</h1>
          <label className="lang">
            <span className="sr-only">{t('popup.language')}</span>
            <select
              value={locale}
              disabled={!ready}
              onChange={(event) => void setLocale(event.target.value as Locale)}
              aria-label={t('popup.language')}
            >
              <option value="ja">日本語</option>
              <option value="en">English</option>
            </select>
          </label>
        </div>
        <p>{t('popup.subtitle')}</p>
      </header>

      <label className="field">
        <span>{t('popup.urlLabel')}</span>
        <input
          type="url"
          value={url}
          placeholder="https://example.com"
          onChange={(event) => setUrl(event.target.value)}
          disabled={disabled}
        />
      </label>

      <button
        type="button"
        className="secondary"
        disabled={disabled || url.trim().length === 0}
        onClick={() => void run('OPEN_URL')}
      >
        {busy === 'opening' ? t('popup.opening') : t('popup.openUrl')}
      </button>

      <div className="actions">
        <button
          type="button"
          className="primary"
          disabled={disabled}
          onClick={() => void run('CAPTURE_FULL')}
        >
          {busy === 'full' ? t('popup.capturing') : t('popup.full')}
        </button>
        <button
          type="button"
          className="primary"
          disabled={disabled}
          onClick={() => void run('CAPTURE_REGION')}
        >
          {busy === 'region' ? t('popup.waitingSelection') : t('popup.region')}
        </button>
      </div>

      {message !== null ? <p className="info">{message}</p> : null}
      {error !== null ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
    </main>
  );
}
