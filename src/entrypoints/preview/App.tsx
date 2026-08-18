import { useEffect, useState } from 'react';
import { QUALITY_PRESETS, type SavePrefs } from '@/features/capture/constants';
import {
  buildDefaultFileName,
  estimateLabel,
  exportCapture,
} from '@/features/capture/exportCapture';
import type { CaptureRecord, ExportFormat, QualityPreset } from '@/features/capture/schema';
import { captureRecordSchema } from '@/features/capture/schema';
import { loadSavePrefs, saveSavePrefs } from '@/features/capture/savePrefs';
import { parseI18nErrorKey } from '@/features/i18n/errors';
import type { Locale, MessageKey } from '@/features/i18n/messages';
import { useI18n } from '@/features/i18n/useI18n';

function getCaptureIdFromUrl(): string | null {
  const id = new URLSearchParams(window.location.search).get('id');
  return id !== null && id.length > 0 ? id : null;
}

const QUALITY_LABEL_KEYS: Record<QualityPreset, MessageKey> = {
  compact: 'quality.compact.label',
  balanced: 'quality.balanced.label',
  ocr: 'quality.ocr.label',
};

const QUALITY_DESC_KEYS: Record<QualityPreset, MessageKey> = {
  compact: 'quality.compact.description',
  balanced: 'quality.balanced.description',
  ocr: 'quality.ocr.description',
};

export function App() {
  const { locale, ready, setLocale, t } = useI18n();
  const [record, setRecord] = useState<CaptureRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [format, setFormat] = useState<ExportFormat>('jpeg');
  const [preset, setPreset] = useState<QualityPreset>('balanced');
  const [fileName, setFileName] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savePrefs, setSavePrefs] = useState<SavePrefs>({
    destinationMode: 'ask',
    downloadsSubdir: 'ScanWeb',
  });

  useEffect(() => {
    void loadSavePrefs().then(setSavePrefs);

    const id = getCaptureIdFromUrl();
    if (id === null) {
      setError('preview.missingId');
      return;
    }

    void browser.runtime
      .sendMessage({ type: 'GET_CAPTURE', id })
      .then((response: unknown) => {
        const payload = response as { record?: unknown };
        const parsed = captureRecordSchema.safeParse(payload.record);
        if (!parsed.success) {
          setError('preview.loadFailed');
          return;
        }
        setRecord(parsed.data);
        setFileName(buildDefaultFileName(parsed.data.title, parsed.data.mode));
      })
      .catch(() => {
        setError('preview.fetchFailed');
      });
  }, []);

  useEffect(() => {
    document.title = `${t('app.name')} - ${t('preview.title')}`;
    // locale が変わったときだけタイトル更新
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locale]);

  const updateSavePrefs = async (next: SavePrefs): Promise<void> => {
    setSavePrefs(next);
    await saveSavePrefs(next);
  };

  const resolveError = (value: string | null): string | null => {
    if (value === null) {
      return null;
    }
    if (
      value === 'preview.missingId' ||
      value === 'preview.loadFailed' ||
      value === 'preview.fetchFailed'
    ) {
      return t(value);
    }
    const key = parseI18nErrorKey(value);
    return key !== null ? t(key) : value;
  };

  const onSave = async (): Promise<void> => {
    if (record === null) {
      return;
    }
    setSaving(true);
    setStatus(null);
    setError(null);
    try {
      await saveSavePrefs(savePrefs);
      const result = await exportCapture(record.imageDataUrl, {
        format,
        preset,
        fileName,
        savePrefs,
      });
      setStatus(t('preview.saved', { size: estimateLabel(result.byteLength) }));
    } catch (unknownError: unknown) {
      if (unknownError instanceof Error) {
        setError(unknownError.message);
      } else {
        setError(t('preview.saveFailed'));
      }
    } finally {
      setSaving(false);
    }
  };

  const displayError = resolveError(error);

  if (error !== null && record === null) {
    return (
      <main className="page">
        <div className="toolbar-lang">
          <select
            value={locale}
            disabled={!ready}
            onChange={(event) => void setLocale(event.target.value as Locale)}
            aria-label={t('preview.language')}
          >
            <option value="ja">日本語</option>
            <option value="en">English</option>
          </select>
        </div>
        <p className="error" role="alert">
          {displayError}
        </p>
      </main>
    );
  }

  if (record === null || !ready) {
    return (
      <main className="page">
        <p>{t('preview.loading')}</p>
      </main>
    );
  }

  return (
    <main className="page">
      <header className="header">
        <div className="header-row">
          <div>
            <h1>{t('preview.title')}</h1>
            <p>
              {record.title || t('preview.untitled')} /{' '}
              {record.mode === 'full' ? t('preview.modeFull') : t('preview.modeRegion')} /{' '}
              {record.width}×{record.height}px
            </p>
          </div>
          <label className="lang">
            <span className="sr-only">{t('preview.language')}</span>
            <select
              value={locale}
              onChange={(event) => void setLocale(event.target.value as Locale)}
              aria-label={t('preview.language')}
            >
              <option value="ja">日本語</option>
              <option value="en">English</option>
            </select>
          </label>
        </div>
      </header>

      <section className="layout">
        <div className="preview-pane">
          <img src={record.imageDataUrl} alt={t('preview.imageAlt')} />
        </div>

        <aside className="controls">
          <fieldset>
            <legend>{t('preview.format')}</legend>
            <label>
              <input
                type="radio"
                name="format"
                checked={format === 'jpeg'}
                onChange={() => setFormat('jpeg')}
              />
              {t('preview.formatJpeg')}
            </label>
            <label>
              <input
                type="radio"
                name="format"
                checked={format === 'png'}
                onChange={() => setFormat('png')}
              />
              {t('preview.formatPng')}
            </label>
            <label>
              <input
                type="radio"
                name="format"
                checked={format === 'pdf'}
                onChange={() => setFormat('pdf')}
              />
              {t('preview.formatPdf')}
            </label>
          </fieldset>

          <fieldset>
            <legend>{t('preview.quality')}</legend>
            {(Object.keys(QUALITY_PRESETS) as QualityPreset[]).map((key) => (
              <label key={key}>
                <input
                  type="radio"
                  name="preset"
                  checked={preset === key}
                  onChange={() => setPreset(key)}
                />
                <span>
                  <strong>{t(QUALITY_LABEL_KEYS[key])}</strong>
                  <small>{t(QUALITY_DESC_KEYS[key])}</small>
                </span>
              </label>
            ))}
          </fieldset>

          <fieldset>
            <legend>{t('preview.destination')}</legend>
            <label>
              <input
                type="radio"
                name="destination"
                checked={savePrefs.destinationMode === 'ask'}
                onChange={() => void updateSavePrefs({ ...savePrefs, destinationMode: 'ask' })}
              />
              <span>
                <strong>{t('preview.destAsk')}</strong>
                <small>{t('preview.destAskHint')}</small>
              </span>
            </label>
            <label>
              <input
                type="radio"
                name="destination"
                checked={savePrefs.destinationMode === 'downloads'}
                onChange={() =>
                  void updateSavePrefs({ ...savePrefs, destinationMode: 'downloads' })
                }
              />
              <span>
                <strong>{t('preview.destDownloads')}</strong>
                <small>{t('preview.destDownloadsHint')}</small>
              </span>
            </label>
            {savePrefs.destinationMode === 'downloads' ? (
              <label className="filename">
                {t('preview.subdir')}
                <input
                  value={savePrefs.downloadsSubdir}
                  placeholder="ScanWeb"
                  onChange={(event) =>
                    setSavePrefs({ ...savePrefs, downloadsSubdir: event.target.value })
                  }
                  onBlur={() => void saveSavePrefs(savePrefs)}
                />
              </label>
            ) : null}
          </fieldset>

          <label className="filename">
            {t('preview.fileName')}
            <input value={fileName} onChange={(event) => setFileName(event.target.value)} />
          </label>

          <button type="button" className="save" disabled={saving} onClick={() => void onSave()}>
            {saving ? t('preview.saving') : t('preview.save')}
          </button>

          {status !== null ? <p className="info">{status}</p> : null}
          {displayError !== null ? (
            <p className="error" role="alert">
              {displayError}
            </p>
          ) : null}

          <p className="hint">{t('preview.hint')}</p>
        </aside>
      </section>
    </main>
  );
}
