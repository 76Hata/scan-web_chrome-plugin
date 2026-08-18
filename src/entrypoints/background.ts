import { captureFullPage, captureRegion, openPreviewTab } from '@/features/capture/captureService';
import { LAST_URL_STORAGE_KEY } from '@/features/capture/constants';
import { getCapture } from '@/features/capture/storage';
import { messageSchema } from '@/features/capture/schema';
import { i18nError } from '@/features/i18n/errors';

function isRestrictedUrl(url: string | undefined): boolean {
  if (url === undefined || url.length === 0) {
    return true;
  }
  return (
    url.startsWith('chrome://') ||
    url.startsWith('chrome-extension://') ||
    url.startsWith('edge://') ||
    url.startsWith('about:') ||
    url.startsWith('https://chrome.google.com/webstore') ||
    url.startsWith('https://chromewebstore.google.com')
  );
}

async function getActiveTab() {
  const tabs = await browser.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  if (tab === undefined || tab.id === undefined) {
    throw i18nError('error.noActiveTab');
  }
  return tab;
}

async function openUrl(rawUrl: string): Promise<void> {
  const normalized = normalizeUrl(rawUrl);
  await browser.storage.local.set({ [LAST_URL_STORAGE_KEY]: normalized });
  const tab = await getActiveTab();
  if (tab.id === undefined) {
    await browser.tabs.create({ url: normalized });
    return;
  }
  await browser.tabs.update(tab.id, { url: normalized });
}

function normalizeUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw i18nError('error.emptyUrl');
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

async function runFullCapture(): Promise<{ id: string }> {
  const tab = await getActiveTab();
  if (tab.id === undefined) {
    throw i18nError('error.noActiveTab');
  }
  if (isRestrictedUrl(tab.url)) {
    throw i18nError('error.restrictedPage');
  }
  const id = await captureFullPage(tab.id);
  await openPreviewTab(id);
  return { id };
}

async function startRegionCapture(): Promise<{ ok: true }> {
  const tab = await getActiveTab();
  if (tab.id === undefined) {
    throw i18nError('error.noActiveTab');
  }
  if (isRestrictedUrl(tab.url)) {
    throw i18nError('error.restrictedPage');
  }

  try {
    await browser.tabs.sendMessage(tab.id, { type: 'CAPTURE_REGION' });
  } catch {
    await browser.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['/content-scripts/content.js'],
    });
    await browser.tabs.sendMessage(tab.id, { type: 'CAPTURE_REGION' });
  }
  return { ok: true };
}

export default defineBackground(() => {
  browser.runtime.onMessage.addListener((message: unknown) => {
    const parsed = messageSchema.safeParse(message);
    if (!parsed.success) {
      return;
    }

    switch (parsed.data.type) {
      case 'OPEN_URL':
        return openUrl(parsed.data.url).then(() => ({ ok: true }));
      case 'CAPTURE_FULL':
        return runFullCapture();
      case 'CAPTURE_REGION':
        return startRegionCapture();
      case 'REGION_SELECTED': {
        const { rect } = parsed.data;
        return (async () => {
          const tab = await getActiveTab();
          if (tab.id === undefined) {
            throw i18nError('error.noActiveTab');
          }
          const id = await captureRegion(tab.id, rect);
          await openPreviewTab(id);
          return { id };
        })();
      }
      case 'REGION_CANCELLED':
        return Promise.resolve({ ok: true });
      case 'GET_CAPTURE':
        return getCapture(parsed.data.id).then((record) => ({ record }));
      default:
        return;
    }
  });
});
