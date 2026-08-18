import { i18nError } from '@/features/i18n/errors';
import { cropImage, stitchVertical } from './imageOps';
import type { PageMetrics, RegionRect } from './schema';
import { saveCapture } from './storage';

function createCaptureId(): string {
  return crypto.randomUUID();
}

async function sendToTab<T>(tabId: number, message: unknown): Promise<T> {
  return browser.tabs.sendMessage(tabId, message) as Promise<T>;
}

async function ensureContentScript(tabId: number): Promise<void> {
  try {
    await sendToTab(tabId, { type: 'GET_PAGE_METRICS' });
  } catch {
    await browser.scripting.executeScript({
      target: { tabId },
      files: ['/content-scripts/content.js'],
    });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Chrome は captureVisibleTab を秒間2回までに制限している */
function getCaptureIntervalMs(): number {
  const maxPerSecond = browser.tabs.MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND ?? 2;
  // 余裕を持たせて 2回/秒 → 約550ms間隔
  return Math.ceil(1000 / Math.max(1, maxPerSecond)) + 50;
}

async function captureVisible(windowId: number, lastCaptureAt: number): Promise<{
  dataUrl: string;
  capturedAt: number;
}> {
  const intervalMs = getCaptureIntervalMs();
  const elapsed = Date.now() - lastCaptureAt;
  if (lastCaptureAt > 0 && elapsed < intervalMs) {
    await sleep(intervalMs - elapsed);
  }

  const dataUrl = await browser.tabs.captureVisibleTab(windowId, { format: 'png' });
  return { dataUrl, capturedAt: Date.now() };
}

export async function captureFullPage(tabId: number): Promise<string> {
  await ensureContentScript(tabId);
  const tab = await browser.tabs.get(tabId);
  if (tab.windowId === undefined) {
    throw i18nError('error.noWindow');
  }

  await sendToTab(tabId, { type: 'PREPARE_CAPTURE' });
  const metrics = await sendToTab<PageMetrics>(tabId, { type: 'GET_PAGE_METRICS' });
  const originalX = metrics.scrollX;
  const originalY = metrics.scrollY;

  const overlap = 40;
  const step = Math.max(1, metrics.viewportHeight - overlap);
  const slices: Array<{ dataUrl: string; y: number }> = [];
  let lastCaptureAt = 0;

  try {
    for (let y = 0; y < metrics.scrollHeight; y += step) {
      const targetY = Math.min(y, Math.max(0, metrics.scrollHeight - metrics.viewportHeight));
      await sendToTab(tabId, { type: 'SCROLL_TO', x: 0, y: targetY });
      // スクロール後に固定/追従ヘッダを再検出して隠す
      await sendToTab(tabId, { type: 'PREPARE_CAPTURE' });
      await sleep(180);
      const captured = await captureVisible(tab.windowId, lastCaptureAt);
      lastCaptureAt = captured.capturedAt;
      slices.push({ dataUrl: captured.dataUrl, y: targetY });
      if (targetY + metrics.viewportHeight >= metrics.scrollHeight) {
        break;
      }
    }

    const stitched = await stitchVertical(
      slices,
      metrics.viewportWidth,
      metrics.scrollHeight,
      metrics.devicePixelRatio,
    );

    const id = createCaptureId();
    await saveCapture({
      id,
      tabId,
      url: tab.url ?? '',
      title: tab.title ?? '',
      capturedAt: new Date().toISOString(),
      mode: 'full',
      width: Math.round(metrics.viewportWidth * metrics.devicePixelRatio),
      height: Math.round(metrics.scrollHeight * metrics.devicePixelRatio),
      imageDataUrl: stitched,
    });

    return id;
  } finally {
    await sendToTab(tabId, { type: 'SCROLL_TO', x: originalX, y: originalY });
    await sendToTab(tabId, { type: 'RESTORE_CAPTURE' });
  }
}

export async function captureRegion(tabId: number, rect: RegionRect): Promise<string> {
  await ensureContentScript(tabId);
  const tab = await browser.tabs.get(tabId);
  if (tab.windowId === undefined) {
    throw i18nError('error.noWindow');
  }

  const metrics = await sendToTab<PageMetrics>(tabId, { type: 'GET_PAGE_METRICS' });
  const originalX = metrics.scrollX;
  const originalY = metrics.scrollY;

  try {
    const targetX = Math.max(0, rect.x);
    const targetY = Math.max(0, rect.y);
    await sendToTab(tabId, { type: 'SCROLL_TO', x: targetX, y: targetY });
    await sendToTab(tabId, { type: 'PREPARE_CAPTURE' });
    await sleep(180);

    const after = await sendToTab<PageMetrics>(tabId, { type: 'GET_PAGE_METRICS' });
    const captured = await captureVisible(tab.windowId, 0);
    const dataUrl = captured.dataUrl;

    const cropRect = {
      x: rect.x - after.scrollX,
      y: rect.y - after.scrollY,
      width: Math.min(rect.width, after.viewportWidth),
      height: Math.min(rect.height, after.viewportHeight),
    };

    if (cropRect.width <= 0 || cropRect.height <= 0) {
      throw i18nError('error.invalidRegion');
    }

    const cropped = await cropImage(dataUrl, cropRect, after.devicePixelRatio);
    const id = createCaptureId();
    await saveCapture({
      id,
      tabId,
      url: tab.url ?? '',
      title: tab.title ?? '',
      capturedAt: new Date().toISOString(),
      mode: 'region',
      width: cropped.width,
      height: cropped.height,
      imageDataUrl: cropped.dataUrl,
    });
    return id;
  } finally {
    await sendToTab(tabId, { type: 'SCROLL_TO', x: originalX, y: originalY });
    await sendToTab(tabId, { type: 'RESTORE_CAPTURE' });
  }
}

export async function openPreviewTab(captureId: string): Promise<void> {
  const url = browser.runtime.getURL(`/preview.html?id=${encodeURIComponent(captureId)}`);
  await browser.tabs.create({ url });
}
