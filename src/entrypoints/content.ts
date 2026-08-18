import {
  getPageMetrics,
  preparePageForCapture,
  restorePageAfterCapture,
  scrollToPosition,
} from '@/features/capture/pageDom';
import { messageSchema, type RegionRect } from '@/features/capture/schema';
import { loadLocale } from '@/features/i18n/localeStore';
import { t } from '@/features/i18n/messages';

const OVERLAY_ROOT_ID = 'scanweb-region-overlay-root';

function removeOverlay(): void {
  document.getElementById(OVERLAY_ROOT_ID)?.remove();
  document.body.style.cursor = '';
}

async function startRegionSelection(): Promise<void> {
  removeOverlay();
  const locale = await loadLocale();

  const root = document.createElement('div');
  root.id = OVERLAY_ROOT_ID;
  root.style.cssText = `
    position: fixed;
    inset: 0;
    z-index: 2147483647;
    cursor: crosshair;
    background: rgba(15, 23, 42, 0.15);
  `;

  const selection = document.createElement('div');
  selection.style.cssText = `
    position: absolute;
    border: 2px solid #0d9488;
    background: rgba(13, 148, 136, 0.2);
    display: none;
    pointer-events: none;
  `;
  root.appendChild(selection);

  const hint = document.createElement('div');
  hint.textContent = t('content.regionHint', locale);
  hint.style.cssText = `
    position: fixed;
    top: 16px;
    left: 50%;
    transform: translateX(-50%);
    background: #0f172a;
    color: #fff;
    padding: 8px 12px;
    border-radius: 8px;
    font: 13px/1.4 sans-serif;
    z-index: 2147483647;
    pointer-events: none;
  `;
  root.appendChild(hint);

  let startX = 0;
  let startY = 0;
  let dragging = false;

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      cleanup();
      void browser.runtime.sendMessage({ type: 'REGION_CANCELLED' });
    }
  };

  const cleanup = (): void => {
    window.removeEventListener('keydown', onKeyDown, true);
    removeOverlay();
  };

  root.addEventListener('mousedown', (event) => {
    event.preventDefault();
    event.stopPropagation();
    dragging = true;
    startX = event.clientX;
    startY = event.clientY;
    selection.style.display = 'block';
    selection.style.left = `${startX}px`;
    selection.style.top = `${startY}px`;
    selection.style.width = '0px';
    selection.style.height = '0px';
  });

  root.addEventListener('mousemove', (event) => {
    if (!dragging) {
      return;
    }
    const currentX = event.clientX;
    const currentY = event.clientY;
    const left = Math.min(startX, currentX);
    const top = Math.min(startY, currentY);
    const width = Math.abs(currentX - startX);
    const height = Math.abs(currentY - startY);
    selection.style.left = `${left}px`;
    selection.style.top = `${top}px`;
    selection.style.width = `${width}px`;
    selection.style.height = `${height}px`;
  });

  root.addEventListener('mouseup', (event) => {
    if (!dragging) {
      return;
    }
    dragging = false;
    const endX = event.clientX;
    const endY = event.clientY;
    const left = Math.min(startX, endX);
    const top = Math.min(startY, endY);
    const width = Math.abs(endX - startX);
    const height = Math.abs(endY - startY);
    cleanup();

    if (width < 4 || height < 4) {
      void browser.runtime.sendMessage({ type: 'REGION_CANCELLED' });
      return;
    }

    const rect: RegionRect = {
      x: left + window.scrollX,
      y: top + window.scrollY,
      width,
      height,
      devicePixelRatio: window.devicePixelRatio || 1,
    };
    void browser.runtime.sendMessage({ type: 'REGION_SELECTED', rect });
  });

  window.addEventListener('keydown', onKeyDown, true);
  document.documentElement.appendChild(root);
}

export default defineContentScript({
  matches: ['http://*/*', 'https://*/*'],
  runAt: 'document_idle',
  main() {
    browser.runtime.onMessage.addListener((message: unknown) => {
      const parsed = messageSchema.safeParse(message);
      if (!parsed.success) {
        return;
      }

      switch (parsed.data.type) {
        case 'GET_PAGE_METRICS':
          return Promise.resolve(getPageMetrics());
        case 'SCROLL_TO':
          return scrollToPosition(parsed.data.x, parsed.data.y).then(() => ({ ok: true }));
        case 'PREPARE_CAPTURE':
          preparePageForCapture();
          return Promise.resolve({ ok: true });
        case 'RESTORE_CAPTURE':
          restorePageAfterCapture();
          return Promise.resolve({ ok: true });
        case 'CAPTURE_REGION':
          return startRegionSelection().then(() => ({ ok: true }));
        default:
          return;
      }
    });
  },
});
