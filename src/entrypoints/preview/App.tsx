import type { openRegionPreview } from '@/features/scrollCapture/session';
import { useEffect, useState } from 'react';
import { DEFAULT_SAVE_PREFS, QUALITY_PRESETS, type SavePrefs } from '@/features/capture/constants';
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
import { targetFailureReason } from '@/features/scrollCapture/failureReason';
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

type RegionPreview = Awaited<ReturnType<typeof openRegionPreview>>;
const regionSession =
  import.meta.env.CHROME && location.hash && !getCaptureIdFromUrl()
    ? import('@/features/scrollCapture/session').then((module) => module.openRegionPreview())
    : null;

export function App() {
  const [region, setRegion] = useState<RegionPreview | null>(null);
  // Reason recorded in the diagnostic JSON when the region preview fails before the capture.
  const [regionFailure, setRegionFailure] = useState('preview_unavailable');
  const [index, setIndex] = useState(0);
  const [exportInfo, setExportInfo] = useState<Record<string, unknown>>({ status: 'not_started' });
  useEffect(() => {
    if (!region || !region.count) return;
    let active = true;
    let url: string | undefined;
    void region
      .read(index)
      .then((blob) => {
        if (!active) return;
        const src = URL.createObjectURL(blob);
        url = src;
        setRecord({ mode: 'region', title: region.title, imageDataUrl: src });
        document.querySelector('.preview-pane')?.scrollTo(0, 0);
      })
      .catch(() => {
        if (active) setError('preview.loadFailed');
      });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [region, index]);

  const { locale, ready, setLocale, t } = useI18n();
  const [record, setRecord] = useState<
    | (Pick<CaptureRecord, 'mode' | 'title' | 'imageDataUrl'> &
        Partial<Pick<CaptureRecord, 'width' | 'height'>>)
    | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const [fileName, setFileName] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [prefsReady, setPrefsReady] = useState(false);
  const [savePrefs, setSavePrefs] = useState<SavePrefs>(DEFAULT_SAVE_PREFS);

  useEffect(() => {
    void loadSavePrefs().then((prefs) => {
      setSavePrefs(prefs);
      setPrefsReady(true);
    });

    if (regionSession) {
      void regionSession
        .then((session) => {
          setRegion(session);
          if (session.count === 0) setError(session.warning || 'preview.loadFailed');
          setFileName(buildDefaultFileName(session.title, 'region'));
        })
        .catch((cause: unknown) => {
          setRegionFailure(targetFailureReason(cause, 'preview_unavailable'));
          setError(cause instanceof Error ? cause.message : 'preview.fetchFailed');
        });
      return;
    }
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

  const setFormat = (format: ExportFormat): void => {
    void updateSavePrefs({ ...savePrefs, format });
  };

  const setPreset = (preset: QualityPreset): void => {
    void updateSavePrefs({ ...savePrefs, preset });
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
    const options = { fileFormat: savePrefs.format, quality: savePrefs.preset };
    setStatus(null);
    setError(null);
    try {
      await saveSavePrefs(savePrefs);
      if (region) {
        const saved = await region.save(savePrefs, fileName, 'split');
        if (savePrefs.format === 'jpeg') {
          setExportInfo({
            ...options,
            status: saved.failed ? 'failed' : 'saved',
            bytes: saved.bytes,
          });
        } else {
          setExportInfo({});
        }
        if (saved.failed) setError(saved.message ?? t('preview.saveFailed'));
        else
          setStatus(saved.message ?? t('preview.saved', { size: estimateLabel(saved.bytes ?? 0) }));
        return;
      }
      const result = await exportCapture(record.imageDataUrl, {
        format: savePrefs.format,
        preset: savePrefs.preset,
        fileName,
        savePrefs,
        title: record.title,
      });
      setExportInfo({
        ...options,
        status: 'saved',
        bytes: result.byteLength,
        pdf: result.pdf ?? null,
      });
      if (import.meta.env.MODE === 'diagnostics' && result.pdf) {
        document.documentElement.dataset.scanwebPdfExport = JSON.stringify(result.pdf);
      } else if (import.meta.env.MODE === 'diagnostics') {
        delete document.documentElement.dataset.scanwebPdfExport;
      }
      setStatus(t('preview.saved', { size: estimateLabel(result.byteLength) }));
    } catch (unknownError: unknown) {
      const cancelled =
        unknownError instanceof Error &&
        parseI18nErrorKey(unknownError.message) === 'error.saveCancelled';
      setExportInfo({
        ...options,
        status: 'failed',
        reason: cancelled ? 'output_save_cancelled' : 'output_save_failed',
      });
      if (unknownError instanceof Error) {
        setError(unknownError.message);
      } else {
        setError(t('preview.saveFailed'));
      }
    } finally {
      setSaving(false);
    }
  };

  // Public diagnostic record. CaptureRecord also contains page data, so it is not copied here.
  const diagnosticDetails = region
    ? {
        ...region.report(),
        ...(exportInfo.fileFormat ? { export: exportInfo } : {}),
        mode: 'region',
        source: 'scroll',
      }
    : record
      ? {
          mode: record.mode,
          source: record.mode === 'full' ? 'full' : 'rectangle',
          width: record.width,
          height: record.height,
          status: 'not_evaluated',
          reasons: [],
          export: exportInfo,
        }
      : {
          mode: 'region',
          source: 'scroll',
          status: 'failed',
          reasons: [regionFailure],
          stage: 'preview_open',
        };
  const diagnosticJson = JSON.stringify(
    {
      schemaVersion: 1,
      extensionVersion: browser.runtime.getManifest().version,
      ...diagnosticDetails,
      settings: { format: savePrefs.format, quality: savePrefs.preset },
    },
    (key: string, value: unknown) => (key === 'frames' && Array.isArray(value) ? undefined : value),
    2,
  );
  const diagnosticRecord = import.meta.env.MODE === 'diagnostics' && (
    <pre hidden id="diagnostic-record">
      {diagnosticJson}
    </pre>
  );
  if (!ready || !prefsReady) {
    return <main className="preview">{t('preview.loading')}</main>;
  }

  if (error !== null && record === null) {
    return (
      <main className="preview error">
        {resolveError(error)}
        {regionSession && diagnosticRecord}
      </main>
    );
  }

  if (record === null) {
    return <main className="preview">{t('preview.loading')}</main>;
  }

  return (
    <main className="preview">
      <section className="layout">
        <div className="preview-pane">
          {region && region.count > 1 && (
            <nav className="tile-navigation">
              <button
                id="preview-prev"
                aria-label={locale === 'ja' ? '前の画像' : 'Previous image'}
                disabled={index === 0}
                onClick={() => setIndex(index - 1)}
              >
                ◀
              </button>
              <span id="preview-counter" aria-live="polite">
                {index + 1} / {region.count}
              </span>
              <button
                id="preview-next"
                aria-label={locale === 'ja' ? '次の画像' : 'Next image'}
                disabled={index === region.count - 1}
                onClick={() => setIndex(index + 1)}
              >
                ▶
              </button>
            </nav>
          )}
          <img src={record.imageDataUrl} alt={t('preview.imageAlt')} />
        </div>

        <aside className="controls">
          <div className="preview-heading">
            <h1>{t('preview.title')}</h1>
            <p className="meta">
              {record.title || t('preview.untitled')}
              {' · '}
              {record.mode === 'full' ? t('preview.modeFull') : t('preview.modeRegion')}
            </p>
            <label className="lang">
              {t('preview.language')}
              <select
                value={locale}
                onChange={(event) => void setLocale(event.target.value as Locale)}
              >
                <option value="en">English</option>
                <option value="ja">日本語</option>
              </select>
            </label>
          </div>
          <fieldset>
            <legend>{t('preview.format')}</legend>
            <label>
              <input
                type="radio"
                name="format"
                value="jpeg"
                checked={savePrefs.format === 'jpeg'}
                onChange={() => setFormat('jpeg')}
              />
              {t('preview.formatJpeg')}
            </label>
            <label>
              <input
                type="radio"
                name="format"
                value="png"
                checked={savePrefs.format === 'png'}
                onChange={() => setFormat('png')}
              />
              {t('preview.formatPng')}
            </label>
            <label>
              <input
                type="radio"
                name="format"
                value="pdf"
                checked={savePrefs.format === 'pdf'}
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
                  value={key}
                  checked={savePrefs.preset === key}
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
                value="ask"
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
                value="downloads"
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
                  onBlur={(event) =>
                    void saveSavePrefs({
                      ...savePrefs,
                      downloadsSubdir: event.target.value,
                    })
                  }
                />
              </label>
            ) : null}
          </fieldset>

          <label className="filename">
            {t('preview.fileName')}
            <input value={fileName} onChange={(event) => setFileName(event.target.value)} />
          </label>

          {import.meta.env.MODE === 'diagnostics' && region && (
            <pre hidden id="result">
              {JSON.stringify(region.report())}
            </pre>
          )}
          {region?.warning && <p className="error">{region.warning}</p>}
          <button
            id="save"
            type="button"
            className="primary"
            disabled={saving}
            onClick={() => void onSave()}
          >
            {saving ? t('preview.saving') : t('preview.save')}
          </button>

          {diagnosticRecord}
          {status !== null ? <p className="ok">{status}</p> : null}
          {error !== null ? <p className="err">{resolveError(error)}</p> : null}
          <p className="hint">{t('preview.hint')}</p>
        </aside>
      </section>
    </main>
  );
}
