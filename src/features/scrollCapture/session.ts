import { exportCapture, saveBlob } from '@/features/capture/exportCapture';
import {
  pdfTileFailureMessages,
  planPdfFromTiles,
  renderPdfFromTiles,
} from '@/features/capture/pdfFromTiles';
import { loadSavePrefs, saveSavePrefs } from '@/features/capture/savePrefs';
import type { QualityPreset } from '@/features/capture/schema';
import { parseI18nErrorKey } from '@/features/i18n/errors';
import { conversationFingerprint } from '@/features/diagnostics/target';
import type { AgentCommands, captureCommand } from '@/features/scrollCapture/agent';
import { targetFailureReason } from '@/features/scrollCapture/failureReason';
import type { Surface } from '@/features/scrollCapture/assembly';
import {
  mergeFailureMessages,
  planMergedPng,
  renderMergedPng,
  resizeTilePng,
} from '@/features/scrollCapture/mergedPng';
import {
  installPageScrollGuard,
  PAGE_SCROLL_COMMAND,
  PAGE_SCROLL_REPLY,
} from '@/features/scrollCapture/pageScrollGuard';
import { openTileStore, type TileStore } from '@/features/scrollCapture/tileStore';
import {
  DEFAULT_RUNNER_OPTIONS,
  runScrollCapture,
  type AgentPort,
  type CaptureOutcome,
} from '@/features/scrollCapture/runner';

import type { SavePrefs } from '@/features/capture/constants';

const regionPreview =
  import.meta.env.MODE !== 'diagnostics' || location.pathname === '/preview.html';
let lastExportStatus: ExportReport['status'] = 'not_started';
let savedBytes = 0;
let message = '';
let captureStatus = '';
let baseName = '';
function setCaptureStatus(value: string) {
  captureStatus = value;
  if (!regionPreview) status.textContent = value;
}
const start = document.querySelector<HTMLButtonElement>('#start')!;
const stop = document.querySelector<HTMLButtonElement>('#stop')!;
const format = document.querySelector<HTMLSelectElement>('#png-format')!;
const pngFormatWrap = document.querySelector<HTMLElement>('#png-format-wrap')!;
const save = document.querySelector<HTMLButtonElement>('#save')!;
const discard = document.querySelector<HTMLButtonElement>('#discard')!;
const saveStatus = document.querySelector('#save-status')!;
const json = document.querySelector<HTMLButtonElement>('#json')!;
const status = document.querySelector('#status')!;
const output = document.querySelector('#result')!;
const previewSummary = document.querySelector('#preview-summary')!;
const gallery = document.querySelector<HTMLElement>('#preview-gallery')!;
const previewPane = document.querySelector<HTMLElement>('#preview-pane')!;
const previewCounter = document.querySelector('#preview-counter')!;
const previewPrev = document.querySelector<HTMLButtonElement>('#preview-prev')!;
const previewNext = document.querySelector<HTMLButtonElement>('#preview-next')!;
const destinationHint = document.querySelector('#destination-hint')!;
const binding = /^#(\d+):([0-9a-f]{64})(?::([0-9a-f]{32}))?$/.exec(location.hash);
const tabId = Number(binding?.[1]);
const fingerprint = binding?.[2];
const regionToken = binding?.[3];
let outcome: CaptureOutcome | undefined;
let stopped = false;
let leaving = false;
let busy = false;
let store: TileStore | undefined;
let exportStamp = '';
const savedTiles = new Set<number>();
let previewUrl: string | undefined;
let previewRequest = 0;
let previewIndex = 0;
let splitPreset: QualityPreset | undefined;
let splitFallback = false;
let downloadError: string | null = null;
let captureTitle = '';

type FileFormat = 'png' | 'pdf';
type PngFormat = 'split' | 'merged' | 'both';
type MergedExport = { status: 'saved' | 'unavailable' | 'failed'; reason: string | null };
type PdfExport = {
  status: 'saved' | 'unavailable' | 'failed';
  reason: string | null;
  pages: number | null;
};
let fileFormat: FileFormat = 'png';
let exportFormat: PngFormat = 'split';
let qualityPreset: QualityPreset = 'balanced';
let mergedExport: MergedExport | null = null;
let pdfExport: PdfExport | null = null;

type ExportReport = {
  fileFormat: FileFormat;
  format: PngFormat;
  quality: QualityPreset;
  merged: MergedExport | null;
  pdf: PdfExport | null;
  status: 'not_started' | 'unavailable' | 'saving' | 'saved' | 'partial' | 'failed' | 'discarded';
  expected: number;
  saved: number;
  failedIndex: number | null;
  splitFallback: boolean;
  downloadError: string | null;
  reason: string | null;
};

function selectedRadio(name: string): string | null {
  const checked = document.querySelector<HTMLInputElement>(`input[name="${name}"]:checked`);
  return checked?.value ?? null;
}

function reportExport(
  state: ExportReport['status'],
  message: string,
  reason: string | null = null,
  failedIndex: number | null = null,
) {
  lastExportStatus = state;
  setMessage(message);
  if (outcome) {
    const report: ExportReport = {
      status: state,
      fileFormat,
      format: exportFormat,
      quality: qualityPreset,
      merged: mergedExport,
      pdf: pdfExport,
      expected: outcome.tiles.length,
      saved: savedTiles.size,
      failedIndex,
      splitFallback,
      downloadError,
      reason,
    };
    outcome.report.export = report;
    if (!regionPreview) output.textContent = JSON.stringify(outcome.report, null, 2);
  }
}

function releasePreviewImage() {
  previewPane.replaceChildren();
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = undefined;
}

function clearPreview() {
  if (regionPreview) return;
  previewRequest++;
  releasePreviewImage();
  gallery.hidden = true;
  previewSummary.textContent = 'プレビューは撮影後に表示されます。';
}

async function showPreview(result: CaptureOutcome, activeStore: TileStore, index = 0) {
  const tiles = result.tiles.filter((tile) => tile.storageKey);
  const tile = tiles[index];
  if (!tile?.storageKey) return;
  const request = ++previewRequest;
  previewIndex = index;
  previewPrev.disabled = index === 0;
  previewNext.disabled = index === tiles.length - 1;
  previewCounter.textContent = `${index + 1} / ${tiles.length}`;
  previewSummary.textContent = `プレビュー · ${tile.width}×${tile.height}px`;
  gallery.hidden = false;
  releasePreviewImage();
  try {
    const blob = await activeStore.read(tile.storageKey);
    if (request !== previewRequest) return;
    const image = new Image();
    previewUrl = URL.createObjectURL(blob);
    image.src = previewUrl;
    image.alt = `撮影画像 ${index + 1}`;
    image.addEventListener('error', () => {
      if (request === previewRequest) previewSummary.textContent = '画像を表示できませんでした。';
    });
    previewPane.append(image);
    previewPane.scrollTop = 0;
  } catch {
    if (request === previewRequest) previewSummary.textContent = '画像を読み込めませんでした。';
  }
}

function navigatePreview(offset: number) {
  if (outcome && store) void showPreview(outcome, store, previewIndex + offset);
}

if (!regionPreview) previewPrev.addEventListener('click', () => navigatePreview(-1));
if (!regionPreview) previewNext.addEventListener('click', () => navigatePreview(1));

function updateButtons() {
  if (regionPreview) return;
  start.disabled = busy || Boolean(regionToken);
  discard.disabled = busy || !store;
  const canSave =
    !busy &&
    Boolean(store) &&
    Boolean(outcome?.tiles.some((tile) => tile.storageKey !== undefined));
  save.disabled = !canSave;
  format.disabled = !canSave || fileFormat !== 'png';
  pngFormatWrap.hidden = fileFormat !== 'png';
  for (const input of document.querySelectorAll<HTMLInputElement>(
    'input[name="file-format"], input[name="quality"]',
  )) {
    input.disabled = !canSave;
  }
  json.disabled = busy || !outcome;
}

async function syncPrefsFromUi() {
  const prefs = await loadSavePrefs();
  const next = {
    ...prefs,
    format: fileFormat === 'pdf' ? ('pdf' as const) : ('png' as const),
    preset: qualityPreset,
  };
  await saveSavePrefs(next);
  destinationHint.textContent =
    next.destinationMode === 'ask'
      ? '保存先: 毎回場所を選ぶ（通常プレビューと同じ設定）'
      : `保存先: ダウンロード/${next.downloadsSubdir || '(直下)'}（通常プレビューと同じ設定）`;
}

async function disposeStore() {
  clearPreview();
  const previous = store;
  store = undefined;
  await previous?.dispose();
}

function waitForDownload(id: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const settle = (state: string | undefined, interruption?: string) => {
      if (state === 'in_progress') return;
      browser.downloads.onChanged.removeListener(onChanged);
      if (state === 'complete') resolve();
      else {
        downloadError =
          interruption ?? (state === 'interrupted' ? 'INTERRUPTED' : 'DOWNLOAD_NOT_FOUND');
        reject(new Error('download_interrupted'));
      }
    };
    const onChanged: Parameters<typeof browser.downloads.onChanged.addListener>[0] = (delta) => {
      if (delta.id === id && delta.state?.current)
        settle(delta.state.current, delta.error?.current);
    };
    browser.downloads.onChanged.addListener(onChanged);
    void browser.downloads.search({ id }).then(
      ([item]) => settle(item?.state, item?.error),
      () => settle(undefined),
    );
  });
}

async function targetTab() {
  if (!Number.isSafeInteger(tabId) || !fingerprint) throw new Error('invalid_binding');
  const tab = await browser.tabs.get(tabId).catch((error: unknown) => {
    console.error('ScanWeb: target tab is unavailable', error);
    throw new Error('target_closed');
  });
  if (!tab.url || (await conversationFingerprint(tab.url)) !== fingerprint) {
    throw new Error('target_changed');
  }
  return tab;
}

const command: AgentPort = async <K extends keyof AgentCommands>(
  name: K,
  arg: AgentCommands[K]['arg'],
) => {
  const [entry] = await browser.scripting.executeScript({
    target: { tabId },
    func: (commandName, payload) => {
      const scope = globalThis as typeof globalThis & {
        scanWebCaptureCommand?: typeof captureCommand;
      };
      return scope.scanWebCaptureCommand?.(commandName, payload);
    },
    args: [name, arg] as [string, Record<string, unknown>],
  });
  if (!entry?.result) throw new Error('agent_unavailable');
  return entry.result as AgentCommands[K]['result'];
};

function canvasSurface(width: number, height: number): Surface {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas_unavailable');
  return {
    put(frame, srcRow, rows, dstRow) {
      const image = ctx.createImageData(width, rows);
      image.data.set(frame.data.subarray(srcRow * width * 4, (srcRow + rows) * width * 4));
      ctx.putImageData(image, 0, dstRow);
    },
    async encode(rows) {
      if (rows === height) return canvas.convertToBlob({ type: 'image/png' });
      const cropped = new OffscreenCanvas(width, rows);
      try {
        const croppedCtx = cropped.getContext('2d');
        if (!croppedCtx) throw new Error('canvas_unavailable');
        croppedCtx.drawImage(canvas, 0, 0);
        return await cropped.convertToBlob({ type: 'image/png' });
      } finally {
        cropped.width = 0;
        cropped.height = 0;
      }
    },
    release() {
      canvas.width = 0;
      canvas.height = 0;
    },
  };
}

async function installGuard() {
  try {
    await browser.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: installPageScrollGuard,
      args: [PAGE_SCROLL_COMMAND, PAGE_SCROLL_REPLY],
    });
  } catch (error) {
    console.error('ScanWeb: page scroll guard was not installed', error);
  }
}

const badge = (text: string) =>
  regionToken ? browser.action.setBadgeText({ tabId, text }).catch(() => {}) : Promise.resolve();

function setMessage(value: string) {
  message = value;
  if (!regionPreview) saveStatus.textContent = value;
}
if (!regionPreview) {
  if (regionToken) {
    document.title = '内部スクロール撮影 | ScanWeb';
    document.querySelector('h1')!.textContent = '内部スクロール撮影';
    document.querySelector('#capture-instructions')!.textContent =
      '撮影中は対象タブを表示したままにしてください。Escで中断できます。';
    start.hidden = true;
  }

  void loadSavePrefs().then((prefs) => {
    // Scroll captures default to PNG so split/merged controls stay available; PDF remains selectable.
    fileFormat = 'png';
    qualityPreset = prefs.preset;
    const fileInput = document.querySelector<HTMLInputElement>(
      'input[name="file-format"][value="png"]',
    );
    if (fileInput) fileInput.checked = true;
    const qualityInput = document.querySelector<HTMLInputElement>(
      `input[name="quality"][value="${qualityPreset}"]`,
    );
    if (qualityInput) qualityInput.checked = true;
    pngFormatWrap.hidden = false;
    destinationHint.textContent =
      prefs.destinationMode === 'ask'
        ? '保存先: 毎回場所を選ぶ（通常プレビューと同じ設定）'
        : `保存先: ダウンロード/${prefs.downloadsSubdir || '(直下)'}（通常プレビューと同じ設定）`;
  });

  for (const input of document.querySelectorAll<HTMLInputElement>('input[name="file-format"]')) {
    input.addEventListener('change', () => {
      fileFormat = selectedRadio('file-format') === 'pdf' ? 'pdf' : 'png';
      pngFormatWrap.hidden = fileFormat !== 'png';
      void syncPrefsFromUi();
      updateButtons();
    });
  }
  for (const input of document.querySelectorAll<HTMLInputElement>('input[name="quality"]')) {
    input.addEventListener('change', () => {
      const value = selectedRadio('quality');
      qualityPreset =
        value === 'compact' || value === 'ocr' || value === 'balanced' ? value : 'balanced';
      void syncPrefsFromUi();
    });
  }
}
async function capture() {
  if (busy || leaving) return;
  busy = true;
  updateButtons();
  if (!regionPreview) stop.disabled = false;
  stopped = false;
  outcome = undefined;
  exportFormat = 'split';
  splitFallback = false;
  downloadError = null;
  splitPreset = undefined;
  mergedExport = null;
  pdfExport = null;
  if (!regionPreview) output.textContent = '';
  clearPreview();
  reportExport('not_started', '');
  savedTiles.clear();
  exportStamp = '';
  let failureReason = 'tile_storage_unavailable';
  try {
    await disposeStore();
    if (leaving) return;
    const sessionStore = await openTileStore();
    store = sessionStore;
    if (leaving) return;
    failureReason = 'capture_setup_failed';
    const tab = await targetTab();
    captureTitle = tab.title ?? '';
    if (regionToken) {
      if (!tab.active) throw new Error('target_not_active');
      await badge('REC');
    } else {
      await browser.windows.update(tab.windowId, { focused: true });
      await browser.tabs.update(tabId, { active: true });
    }
    if (leaving) return;
    if (stopped) {
      failureReason = 'aborted_by_user';
      throw new Error(failureReason);
    }
    await browser.scripting.executeScript({
      target: { tabId },
      files: ['/scroll-capture-agent.js'],
    });
    const targetUrl = new URL(tab.url!);
    if (targetUrl.origin === 'https://chatgpt.com' && /^\/c\/[^/]+/.test(targetUrl.pathname)) {
      await installGuard();
    }
    let activeChanged = false;
    const onActivated = ({ windowId, tabId: activeId }: { windowId: number; tabId: number }) => {
      if (windowId === tab.windowId && activeId !== tabId) activeChanged = true;
    };
    const lifetime = regionToken
      ? browser.tabs.connect(tabId, { name: `scanweb-region:${regionToken}`, frameId: 0 })
      : undefined;
    browser.tabs.onActivated.addListener(onActivated);
    try {
      outcome = await runScrollCapture<ImageBitmap>(
        {
          agent: command,
          async captureVisible() {
            const assertActive = async () => {
              const current = await targetTab();
              if (activeChanged || !current.active || current.windowId !== tab.windowId) {
                throw new Error('target_not_active');
              }
            };
            await assertActive();
            const data = await browser.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
            await assertActive();
            return createImageBitmap(await (await fetch(data)).blob());
          },
          crop(bitmap, rect) {
            const canvas = new OffscreenCanvas(rect.width, rect.height);
            try {
              const ctx = canvas.getContext('2d', { willReadFrequently: true });
              if (!ctx) throw new Error('canvas_unavailable');
              ctx.drawImage(
                bitmap,
                rect.x,
                rect.y,
                rect.width,
                rect.height,
                0,
                0,
                rect.width,
                rect.height,
              );
              return ctx.getImageData(0, 0, rect.width, rect.height);
            } finally {
              canvas.width = 0;
              canvas.height = 0;
            }
          },
          release: (bitmap) => bitmap.close(),
          createSurface: canvasSurface,
          persistTile: (index, blob) => sessionStore.write(index, blob),
          now: () => performance.now(),
          shouldStop: () => stopped,
          heapUsedBytes: () =>
            (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory
              ?.usedJSHeapSize ?? null,
          onProgress: ({ phase, frames }) => {
            setCaptureStatus(`${phase} · ${frames} 枚撮影`);
          },
        },
        {
          ...DEFAULT_RUNNER_OPTIONS,
          ...(regionToken ? { regionToken } : fingerprint ? { fingerprint } : {}),
          captureIntervalMs:
            Math.ceil(1000 / (browser.tabs.MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND ?? 2)) + 100,
        },
      );
    } finally {
      browser.tabs.onActivated.removeListener(onActivated);
      lifetime?.disconnect();
    }
    const available = outcome.tiles.filter((tile) => tile.storageKey !== undefined).length;
    setCaptureStatus(
      `撮影判定 ${outcome.verdict.status} · 一時保存済み PNG ${available} 枚` +
        (outcome.verdict.reasons.length ? ` · ${outcome.verdict.reasons.join(', ')}` : ''),
    );
    if (available > 0) {
      const missing = outcome.tiles.length - available;
      reportExport(
        'not_started',
        missing ? `${missing} 枚の一時保存に失敗しました。` : '画像は未保存です。',
      );
      if (!regionPreview) await showPreview(outcome, sessionStore);
    } else {
      reportExport(
        'unavailable',
        '保存できる画像がありません。',
        outcome.verdict.reasons[0] ?? null,
      );
      await disposeStore().catch(() => {});
    }
  } catch (error) {
    const reason =
      failureReason === 'capture_setup_failed'
        ? targetFailureReason(error, failureReason)
        : failureReason;
    if (reason === 'capture_setup_failed') console.error('ScanWeb: capture did not start', error);
    const verdict = { status: 'failed' as const, reasons: [reason] };
    outcome = { verdict, report: { ...verdict, coverage: null }, tiles: [] };
    setCaptureStatus(
      failureReason === 'tile_storage_unavailable'
        ? 'PNG の一時保存領域を準備できませんでした。'
        : failureReason === 'aborted_by_user'
          ? '撮影を中断しました。'
          : '撮影を開始できませんでした。',
    );
    reportExport('unavailable', '保存できる画像がありません。', reason);
    await disposeStore().catch(() => {});
  } finally {
    if (leaving) await disposeStore().catch(() => {});
    busy = false;
    if (!regionPreview) stop.disabled = true;
    updateButtons();
    await badge('');
  }
}

addEventListener(
  'pagehide',
  () => {
    stopped = leaving = true;
    if (!busy) void disposeStore().catch(() => {});
    void badge('');
  },
  { once: true },
);
addEventListener('pageshow', (event) => {
  if (event.persisted && leaving) location.reload();
});

if (!regionPreview) {
  start.addEventListener('click', () => void capture());

  void targetTab()
    .then(async (tab) => {
      document.querySelector('#target')!.textContent =
        `対象タブ ${tabId} · ${tab.title || (regionToken ? '内部スクロール領域' : 'ChatGPT')}`;
      if (!regionToken) {
        start.disabled = false;
        return;
      }
      await capture();
      const current = await browser.tabs.get(tabId);
      const result = await browser.tabs.getCurrent();
      if (current.active && result?.id !== undefined) {
        await browser.tabs.update(result.id, { active: true });
      }
    })
    .catch(() => {
      if (!outcome)
        status.textContent = regionToken
          ? '対象の領域を選び直してください。'
          : '対象の ChatGPT 会話タブから開き直してください。';
    });

  stop.addEventListener('click', () => {
    stopped = true;
    stop.disabled = true;
  });

  discard.addEventListener('click', async () => {
    if (busy || !store) return;
    busy = true;
    updateButtons();
    try {
      await disposeStore();
      reportExport('discarded', '一時保存した PNG を破棄しました。');
    } catch {
      saveStatus.textContent = '一時保存した PNG を削除できませんでした。';
    } finally {
      busy = false;
      updateButtons();
    }
  });

  save.addEventListener('click', () => void saveTiles());
  json.addEventListener('click', async () => {
    if (busy || !outcome) return;
    try {
      const blob = new Blob([JSON.stringify(outcome.report, null, 2)], {
        type: 'application/json',
      });
      await saveBlob(
        blob,
        'scanweb-scroll-capture.json',
        'application/json',
        await loadSavePrefs(),
      );
    } catch {
      saveStatus.textContent = '結果 JSON の保存が中断されました。';
    }
  });
}
function saveWasCancelled(error: unknown): boolean {
  return (
    (error instanceof Error && parseI18nErrorKey(error.message) === 'error.saveCancelled') ||
    downloadError === 'USER_CANCELED'
  );
}

async function saveMerged(
  result: CaptureOutcome,
  activeStore: TileStore,
  prefs: Awaited<ReturnType<typeof loadSavePrefs>>,
): Promise<MergedExport & { message: string }> {
  const plan = planMergedPng(result.verdict.status === 'complete', result.tiles, qualityPreset);
  const rendered =
    'reason' in plan ? plan : await renderMergedPng(plan, activeStore.read, qualityPreset);
  if ('reason' in rendered) {
    return {
      status: 'unavailable',
      reason: rendered.reason,
      message: `結合PNGを生成できませんでした。${mergeFailureMessages[rendered.reason]} `,
    };
  }
  try {
    if (leaving) throw new Error('page_closed');
    const name = `${baseName || `scanweb-scroll-${result.verdict.status}-${exportStamp}`}${baseName && exportFormat === 'merged' ? '' : '-merged'}.png`;
    await saveBlob(rendered.png, name, 'image/png', prefs, waitForDownload);
    savedBytes += rendered.png.size;
    return { status: 'saved', reason: null, message: '結合PNGを保存しました。' };
  } catch (error) {
    const cancelled = saveWasCancelled(error);
    return {
      status: 'failed',
      reason: cancelled ? 'output_save_cancelled' : 'merged_output_save_failed',
      message: cancelled
        ? '結合PNGの保存をキャンセルしました。'
        : '結合PNGを保存できませんでした。',
    };
  }
}

async function savePdf(
  result: CaptureOutcome,
  activeStore: TileStore,
  prefs: Awaited<ReturnType<typeof loadSavePrefs>>,
): Promise<PdfExport & { message: string }> {
  const plan = planPdfFromTiles(result.verdict.status === 'complete', result.tiles);
  const rendered =
    'reason' in plan
      ? plan
      : await renderPdfFromTiles(plan, activeStore.read, qualityPreset, captureTitle);
  if ('reason' in rendered) {
    return {
      status: 'unavailable',
      reason: rendered.reason,
      pages: null,
      message: `PDFを生成できませんでした。${pdfTileFailureMessages[rendered.reason]} `,
    };
  }
  try {
    if (leaving) throw new Error('page_closed');
    const name = `${baseName || `scanweb-scroll-${result.verdict.status}-${exportStamp}`}.pdf`;
    await saveBlob(rendered.pdf, name, 'application/pdf', prefs, waitForDownload);
    savedBytes += rendered.pdf.size;
    return {
      status: 'saved',
      reason: null,
      pages: rendered.pages,
      message: `PDF ${rendered.pages} ページを保存しました。`,
    };
  } catch (error) {
    const cancelled = saveWasCancelled(error);
    return {
      status: 'failed',
      reason: cancelled ? 'output_save_cancelled' : 'pdf_output_save_failed',
      pages: null,
      message: cancelled ? 'PDFの保存をキャンセルしました。' : 'PDFを保存できませんでした。',
    };
  }
}

async function saveTiles(options?: { prefs: SavePrefs; name: string; png: PngFormat }) {
  const result = outcome;
  const activeStore = store;
  if (busy || !result || !activeStore) return;
  busy = true;
  updateButtons();
  if (options) {
    fileFormat = options.prefs.format === 'pdf' ? 'pdf' : 'png';
    qualityPreset = options.prefs.preset;
    exportFormat = options.png;
    if (baseName !== options.name) savedTiles.clear();
    baseName = options.name;
  } else {
    fileFormat = selectedRadio('file-format') === 'pdf' ? 'pdf' : 'png';
    const quality = selectedRadio('quality');
    qualityPreset =
      quality === 'compact' || quality === 'ocr' || quality === 'balanced' ? quality : 'balanced';
    exportFormat = format.value === 'merged' || format.value === 'both' ? format.value : 'split';
  }
  mergedExport = null;
  pdfExport = null;
  splitFallback = false;
  downloadError = null;
  let merged: Awaited<ReturnType<typeof saveMerged>> | undefined;
  const available = result.tiles.filter((tile) => tile.storageKey !== undefined).length;
  if (!exportStamp || savedTiles.size === available || splitPreset !== qualityPreset) {
    splitPreset = qualityPreset;
    savedTiles.clear();
    exportStamp = new Date().toISOString().replace(/[:.]/g, '-');
  }
  let failedIndex: number | null = null;
  let reason = 'save_preferences_failed';
  reportExport(
    'saving',
    fileFormat === 'pdf' ? 'PDF を保存しています。' : 'PNG を保存しています。',
  );
  try {
    const prefs = options?.prefs ?? (await loadSavePrefs());
    const nextPrefs = {
      ...prefs,
      format: fileFormat === 'pdf' ? ('pdf' as const) : ('png' as const),
      preset: qualityPreset,
    };
    if (!options) await saveSavePrefs(nextPrefs);

    if (fileFormat === 'pdf') {
      const pdf = await savePdf(result, activeStore, nextPrefs);
      pdfExport = { status: pdf.status, reason: pdf.reason, pages: pdf.pages };
      if (leaving) return;
      if (pdf.status === 'saved') {
        reportExport('saved', pdf.message);
        return;
      }
      if (pdf.status === 'failed') {
        reportExport('failed', pdf.message, pdf.reason);
        return;
      }
      reportExport('unavailable', pdf.message, pdf.reason);
      if (!window.confirm(`${pdf.message}取得済みの画像を分割PNGで保存しますか？`)) return;
      splitFallback = true;
    }

    if (fileFormat === 'png' && exportFormat === 'merged') {
      merged = await saveMerged(result, activeStore, nextPrefs);
      mergedExport = { status: merged.status, reason: merged.reason };
      if (leaving) return;
      reportExport(merged.status, merged.message, merged.reason);
      if (merged.status !== 'unavailable') return;
      if (!window.confirm(`${merged.message}取得済みの画像を分割PNGで保存しますか？`)) return;
      splitFallback = true;
    }
    reportExport(
      'saving',
      '分割PNGを保存しています。',
      merged?.reason ?? pdfExport?.reason ?? null,
    );
    for (const tile of result.tiles) {
      if (leaving) return;
      if (tile.storageKey === undefined || savedTiles.has(tile.index)) continue;
      failedIndex = tile.index;
      reason = 'tile_read_failed';
      let png: Blob = await activeStore.read(tile.storageKey);
      if (!png.size || (tile.bytes !== undefined && png.size !== tile.bytes)) {
        throw new Error('tile_size_changed');
      }
      if (qualityPreset !== 'balanced') {
        const rendered = await resizeTilePng(tile, png, qualityPreset);
        if ('reason' in rendered) {
          reason = rendered.reason;
          throw new Error(mergeFailureMessages[rendered.reason]);
        }
        png = rendered.png;
      }
      if (leaving) return;
      const name = `${baseName || `scanweb-scroll-${result.verdict.status}-${exportStamp}`}${baseName && available === 1 ? '' : '-' + String(tile.index + 1).padStart(3, '0')}.png`;
      reason = 'output_save_failed';
      await saveBlob(png, name, 'image/png', nextPrefs, waitForDownload);
      savedBytes += png.size;
      savedTiles.add(tile.index);
    }
    if (fileFormat === 'png' && exportFormat === 'both' && !leaving) {
      merged = await saveMerged(result, activeStore, nextPrefs);
      mergedExport = { status: merged.status, reason: merged.reason };
    }
    if (leaving) return;
    const message = `分割PNG ${savedTiles.size} 枚を保存しました。`;
    if (savedTiles.size === result.tiles.length) {
      const pdfNote =
        pdfExport && pdfExport.status !== 'saved' && pdfExport.reason
          ? `結合できなかったPDF理由: ${pdfTileFailureMessages[pdfExport.reason as keyof typeof pdfTileFailureMessages] ?? pdfExport.reason} `
          : '';
      reportExport(
        (merged && merged.status !== 'saved') || (pdfExport && pdfExport.status !== 'saved')
          ? 'partial'
          : 'saved',
        pdfNote + (merged?.message ?? '') + message,
        merged?.reason ?? pdfExport?.reason ?? null,
      );
    } else {
      reportExport(
        'partial',
        (merged?.message ?? '') +
          `分割PNG ${savedTiles.size}/${result.tiles.length} 枚を保存しました。一時保存に失敗した画像があります。`,
        'tile_persist_failed',
        result.tiles.find((tile) => tile.storageKey === undefined)?.index ?? null,
      );
    }
  } catch (error) {
    const cancelled = reason === 'output_save_failed' && saveWasCancelled(error);
    reportExport(
      savedTiles.size ? 'partial' : 'failed',
      (merged?.message ?? '') +
        (cancelled ? '保存をキャンセルしました。' : '保存を完了できませんでした。') +
        (downloadError ? `ダウンロード中断（${downloadError}）。` : '') +
        `${savedTiles.size}/${result.tiles.length} 枚を保存済みです。`,
      cancelled ? 'output_save_cancelled' : reason,
      failedIndex,
    );
  } finally {
    if (leaving) await disposeStore().catch(() => {});
    busy = false;
    updateButtons();
  }
}

export async function openRegionPreview() {
  if (!regionPreview || !regionToken) throw new Error('対象の領域を選び直してください。');
  const tab = await targetTab();
  await capture();
  const current = await browser.tabs.get(tabId);
  const result = await browser.tabs.getCurrent();
  if (current.active && result?.id !== undefined)
    await browser.tabs.update(result.id, { active: true });
  const activeStore = store;
  const captured = outcome;
  if (!captured) throw new Error(captureStatus || '撮影を開始できませんでした。');
  const keys = captured.tiles.flatMap((tile) => (tile.storageKey ? [tile.storageKey] : []));
  return {
    title: captureTitle || (tab.title ?? ''),
    count: keys.length,
    warning:
      captured.verdict.status === 'complete' && keys.length === captured.tiles.length
        ? ''
        : captureStatus,
    report: () => captured.report,
    async read(index: number) {
      const key = keys[index];
      if (!activeStore || !key) throw new Error('tile_unavailable');
      return activeStore.read(key);
    },
    async save(prefs: SavePrefs, fileName: string, png: PngFormat) {
      void png;
      if (!activeStore || keys.length === 0) throw new Error('tile_unavailable');
      const name = fileName.replace(/\.(png|jpe?g|pdf)$/i, '').trim() || 'scanweb';
      if (prefs.format === 'jpeg') {
        let bytes = 0;
        for (const [index, key] of keys.entries()) {
          if (leaving) throw new Error('page_closed');
          const url = URL.createObjectURL(await activeStore.read(key));
          try {
            const saved = await exportCapture(url, {
              format: 'jpeg',
              preset: prefs.preset,
              fileName: keys.length === 1 ? name : name + '-' + String(index + 1).padStart(3, '0'),
              savePrefs: prefs,
            });
            bytes += saved.byteLength;
          } finally {
            URL.revokeObjectURL(url);
          }
        }
        return { bytes };
      }
      savedBytes = 0;
      await saveTiles({ prefs, name, png: 'split' });
      if (lastExportStatus === 'saved') return { bytes: savedBytes };
      return { message, failed: true };
    },
  };
}
