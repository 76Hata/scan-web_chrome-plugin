import { i18nError } from '@/features/i18n/errors';
import { composeRegionFromTiles, stitchVertical } from './imageOps';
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

async function captureVisible(
  windowId: number,
  lastCaptureAt: number,
): Promise<{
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

  const metrics = await sendToTab<PageMetrics>(tabId, { type: 'GET_PAGE_METRICS' });
  const originalX = metrics.scrollX;
  const originalY = metrics.scrollY;

  // 先頭で固定 UI の外観を1枚確保（非表示前）
  await sendToTab(tabId, { type: 'SCROLL_TO', x: 0, y: 0 });
  await sleep(180);
  const fixedChrome = await sendToTab<
    Array<{
      x: number;
      y: number;
      width: number;
      height: number;
      kind: 'side-left' | 'side-right' | 'top' | 'bottom' | 'other';
    }>
  >(tabId, { type: 'GET_FIXED_CHROME' });
  let chromeSourceDataUrl: string | undefined;
  let lastCaptureAt = 0;
  if (fixedChrome.length > 0) {
    const chromeShot = await captureVisible(tab.windowId, lastCaptureAt);
    lastCaptureAt = chromeShot.capturedAt;
    chromeSourceDataUrl = chromeShot.dataUrl;
  }

  const overlap = 40;
  const step = Math.max(1, metrics.viewportHeight - overlap);
  const slices: Array<{ dataUrl: string; y: number }> = [];

  try {
    for (let y = 0; y < metrics.scrollHeight; y += step) {
      const targetY = Math.min(y, Math.max(0, metrics.scrollHeight - metrics.viewportHeight));
      await sendToTab(tabId, { type: 'SCROLL_TO', x: 0, y: targetY });
      // コンテンツ結合用に固定 UI を一時非表示（外観は chrome ショットから合成）
      await sendToTab(tabId, { type: 'PREPARE_CAPTURE' });
      await sleep(180);
      const captured = await captureVisible(tab.windowId, lastCaptureAt);
      lastCaptureAt = captured.capturedAt;
      slices.push({ dataUrl: captured.dataUrl, y: targetY });
      await sendToTab(tabId, { type: 'RESTORE_CAPTURE' });
      if (targetY + metrics.viewportHeight >= metrics.scrollHeight) {
        break;
      }
    }

    const stitched = await stitchVertical(
      slices,
      metrics.viewportWidth,
      metrics.scrollHeight,
      metrics.devicePixelRatio,
      fixedChrome,
      chromeSourceDataUrl,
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

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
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

  const region = {
    x: clamp(rect.x, 0, metrics.scrollWidth),
    y: clamp(rect.y, 0, metrics.scrollHeight),
    width: Math.max(
      1,
      Math.min(rect.width, metrics.scrollWidth - clamp(rect.x, 0, metrics.scrollWidth)),
    ),
    height: Math.max(
      1,
      Math.min(rect.height, metrics.scrollHeight - clamp(rect.y, 0, metrics.scrollHeight)),
    ),
  };

  if (region.width < 1 || region.height < 1) {
    throw i18nError('error.invalidRegion');
  }

  const overlap = 40;
  const stepX = Math.max(1, metrics.viewportWidth - overlap);
  const stepY = Math.max(1, metrics.viewportHeight - overlap);
  const maxScrollX = Math.max(0, metrics.scrollWidth - metrics.viewportWidth);
  const maxScrollY = Math.max(0, metrics.scrollHeight - metrics.viewportHeight);
  const tiles: Array<{ dataUrl: string; scrollX: number; scrollY: number }> = [];
  let lastCaptureAt = 0;

  try {
    for (let y = region.y; y < region.y + region.height; y += stepY) {
      for (let x = region.x; x < region.x + region.width; x += stepX) {
        const scrollX = clamp(x, 0, maxScrollX);
        const scrollY = clamp(y, 0, maxScrollY);
        await sendToTab(tabId, { type: 'SCROLL_TO', x: scrollX, y: scrollY });
        await sendToTab(tabId, { type: 'PREPARE_CAPTURE' });
        await sleep(180);

        const after = await sendToTab<PageMetrics>(tabId, { type: 'GET_PAGE_METRICS' });
        const captured = await captureVisible(tab.windowId, lastCaptureAt);
        lastCaptureAt = captured.capturedAt;
        tiles.push({
          dataUrl: captured.dataUrl,
          scrollX: after.scrollX,
          scrollY: after.scrollY,
        });

        if (scrollX + metrics.viewportWidth >= region.x + region.width) {
          break;
        }
      }
      const lastY = clamp(y, 0, maxScrollY);
      if (lastY + metrics.viewportHeight >= region.y + region.height) {
        break;
      }
    }

    const composed = await composeRegionFromTiles(
      tiles,
      region,
      metrics.viewportWidth,
      metrics.viewportHeight,
      metrics.devicePixelRatio,
    );

    const id = createCaptureId();
    await saveCapture({
      id,
      tabId,
      url: tab.url ?? '',
      title: tab.title ?? '',
      capturedAt: new Date().toISOString(),
      mode: 'region',
      width: composed.width,
      height: composed.height,
      imageDataUrl: composed.dataUrl,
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
