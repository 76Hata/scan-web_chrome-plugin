import {
  getPageMetrics,
  preparePageForCapture,
  restorePageAfterCapture,
  scrollToPosition,
} from '@/features/capture/pageDom';
import { messageSchema, type RegionRect } from '@/features/capture/schema';
import {
  isVerticalRegion,
  offerRegion,
  outerVerticalRegion,
} from '@/features/scrollCapture/regionTarget';
import { loadLocale } from '@/features/i18n/localeStore';
import { t } from '@/features/i18n/messages';

const OVERLAY_ROOT_ID = 'scanweb-region-overlay-root';
const HINT_ID = 'scanweb-region-hint';
const EDGE_PX = 48;
const AUTO_SCROLL_PX = 28;
const REGION_SCROLL = import.meta.env.CHROME;

function removeOverlay(): void {
  document.getElementById(OVERLAY_ROOT_ID)?.remove();
  document.getElementById(HINT_ID)?.remove();
  document.documentElement.style.removeProperty('overflow-anchor');
  if (document.body) {
    document.body.style.removeProperty('overflow-anchor');
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function isOurUi(el: Element): boolean {
  if (el.id === OVERLAY_ROOT_ID || el.id === HINT_ID) {
    return true;
  }
  return el.closest(`#${OVERLAY_ROOT_ID}`) !== null || el.closest(`#${HINT_ID}`) !== null;
}

/** display がブロック相当か（inline / inline-block 等は除外） */
function isBlockLike(el: Element): boolean {
  if (!(el instanceof HTMLElement)) {
    return false;
  }
  const display = getComputedStyle(el).display;
  return (
    display === 'block' ||
    display === 'flex' ||
    display === 'grid' ||
    display === 'flow-root' ||
    display === 'list-item' ||
    display === 'table' ||
    display === 'table-row' ||
    display === 'table-row-group' ||
    display === 'table-header-group' ||
    display === 'table-footer-group'
  );
}

function isExcludedTag(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  // テキスト・ラベル系は対象外（親のブロックへ辿る）
  return (
    tag === 'label' ||
    tag === 'span' ||
    tag === 'a' ||
    tag === 'b' ||
    tag === 'i' ||
    tag === 'em' ||
    tag === 'strong' ||
    tag === 'small' ||
    tag === 'code' ||
    tag === 'mark' ||
    tag === 'abbr' ||
    tag === 'time' ||
    tag === 'sub' ||
    tag === 'sup' ||
    tag === 'button' ||
    tag === 'input' ||
    tag === 'textarea' ||
    tag === 'select' ||
    tag === 'option' ||
    tag === 'img' ||
    tag === 'svg' ||
    tag === 'path' ||
    tag === 'br' ||
    tag === 'wbr'
  );
}

/** カーソル下から、選択可能なブロック要素まで親を辿る */
function resolveBlockTarget(el: Element | null): Element | null {
  let current: Element | null = el;
  while (current !== null && current !== document.documentElement && current !== document.body) {
    if (REGION_SCROLL && isVerticalRegion(current)) return current;
    if (!isOurUi(current) && !isExcludedTag(current) && isBlockLike(current)) {
      const rect = current.getBoundingClientRect();
      if (rect.width >= 2 && rect.height >= 2) {
        return current;
      }
    }
    current = current.parentElement;
  }
  return null;
}

/** カーソル下のブロック要素（オーバーレイ・インライン／ラベル等は除外） */
function pickElementAt(clientX: number, clientY: number): Element | null {
  const stack = document.elementsFromPoint(clientX, clientY);
  for (const el of stack) {
    if (!(el instanceof Element) || isOurUi(el)) {
      continue;
    }
    if (el === document.documentElement || el === document.body) {
      continue;
    }
    const block = resolveBlockTarget(el);
    if (block !== null) {
      return block;
    }
  }
  return null;
}

function clientRectToPageRect(rect: DOMRect): RegionRect {
  return {
    x: rect.left + window.scrollX,
    y: rect.top + window.scrollY,
    width: rect.width,
    height: rect.height,
    devicePixelRatio: window.devicePixelRatio || 1,
  };
}

let cancelSelection: (() => void) | undefined;

async function startRegionSelection(): Promise<void> {
  const locale = await loadLocale();
  cancelSelection?.();
  removeOverlay();

  document.documentElement.style.setProperty('overflow-anchor', 'none');
  if (document.body) {
    document.body.style.setProperty('overflow-anchor', 'none');
  }

  const root = document.createElement('div');
  root.id = OVERLAY_ROOT_ID;
  root.style.cssText = `
    position: fixed;
    inset: 0;
    z-index: 2147483646;
    cursor: crosshair;
    background: rgba(15, 23, 42, 0.12);
  `;

  const selection = document.createElement('div');
  selection.style.cssText = `
    position: fixed;
    border: 2px solid #0d9488;
    background: rgba(13, 148, 136, 0.2);
    display: none;
    pointer-events: none;
    box-sizing: border-box;
  `;
  root.appendChild(selection);

  const hint = document.createElement('div');
  hint.id = HINT_ID;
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
    max-width: min(90vw, 480px);
    text-align: center;
  `;

  let lockedStart: Readonly<{ x: number; y: number }> | null = null;
  let endPageX = 0;
  let endPageY = 0;
  let dragging = false;
  let elementPickMode = false;
  let hoveredElement: Element | null = null;
  let widenedFrom: Element | null = null;
  let widenedTo: Element | null = null;
  let lastClientX = 0;
  let lastClientY = 0;
  let autoScrollRaf: number | null = null;

  const updateHint = (): void => {
    hint.textContent = elementPickMode
      ? REGION_SCROLL && isVerticalRegion(hoveredElement)
        ? locale === 'ja'
          ? '内部スクロール全体を撮影 · 右クリックで開始 · Shiftで外側を選択'
          : 'Capture scrollable content · Right-click to start · Shift to select the outer region'
        : t('content.regionHintElement', locale)
      : t('content.regionHint', locale);
  };
  updateHint();

  const paintDragSelection = (): void => {
    if (!dragging || lockedStart === null) {
      return;
    }
    const leftPage = Math.min(lockedStart.x, endPageX);
    const topPage = Math.min(lockedStart.y, endPageY);
    const width = Math.abs(endPageX - lockedStart.x);
    const height = Math.abs(endPageY - lockedStart.y);

    selection.style.display = 'block';
    selection.style.borderColor = '#0d9488';
    selection.style.background = 'rgba(13, 148, 136, 0.2)';
    selection.style.left = `${leftPage - window.scrollX}px`;
    selection.style.top = `${topPage - window.scrollY}px`;
    selection.style.width = `${width}px`;
    selection.style.height = `${height}px`;
  };

  const paintElementSelection = (el: Element | null): void => {
    hoveredElement = el;
    if (REGION_SCROLL) updateHint();
    if (el === null) {
      selection.style.display = 'none';
      return;
    }
    const rect = el.getBoundingClientRect();
    selection.style.display = 'block';
    const internal = REGION_SCROLL && isVerticalRegion(el);
    selection.style.borderColor = internal ? '#a21caf' : '#2563eb';
    selection.style.background = internal ? 'rgba(162, 28, 175, 0.2)' : 'rgba(37, 99, 235, 0.2)';
    selection.style.left = `${rect.left}px`;
    selection.style.top = `${rect.top}px`;
    selection.style.width = `${rect.width}px`;
    selection.style.height = `${rect.height}px`;
  };

  const setEndFromClient = (clientX: number, clientY: number): void => {
    endPageX = clientX + window.scrollX;
    endPageY = clientY + window.scrollY;
    paintDragSelection();
  };

  const enterElementPickMode = (): void => {
    if (elementPickMode) {
      return;
    }
    // ドラッグ途中なら中断して要素選択へ
    dragging = false;
    lockedStart = null;
    stopAutoScroll();
    elementPickMode = true;
    root.style.pointerEvents = 'none';
    root.style.cursor = 'pointer';
    root.style.background = 'rgba(15, 23, 42, 0.06)';
    updateHint();
    refreshElementUnderCursor();
  };

  const leaveElementPickMode = (): void => {
    if (!elementPickMode) {
      return;
    }
    elementPickMode = false;
    hoveredElement = null;
    if (REGION_SCROLL) widenedFrom = widenedTo = null;
    root.style.pointerEvents = 'auto';
    root.style.cursor = 'crosshair';
    root.style.background = 'rgba(15, 23, 42, 0.12)';
    selection.style.display = 'none';
    selection.style.borderColor = '#0d9488';
    selection.style.background = 'rgba(13, 148, 136, 0.2)';
    updateHint();
  };

  const refreshElementUnderCursor = (): void => {
    if (!elementPickMode) {
      return;
    }
    const base = pickElementAt(lastClientX, lastClientY);
    if (REGION_SCROLL && base !== widenedFrom) widenedFrom = widenedTo = null;
    paintElementSelection((REGION_SCROLL && widenedTo) || base);
  };

  const stopAutoScroll = (): void => {
    if (autoScrollRaf !== null) {
      cancelAnimationFrame(autoScrollRaf);
      autoScrollRaf = null;
    }
  };

  const autoScrollTick = (): void => {
    if (!dragging || lockedStart === null || elementPickMode) {
      stopAutoScroll();
      return;
    }

    let dx = 0;
    let dy = 0;
    if (lastClientX < EDGE_PX) {
      dx = -AUTO_SCROLL_PX;
    } else if (lastClientX > window.innerWidth - EDGE_PX) {
      dx = AUTO_SCROLL_PX;
    }
    if (lastClientY < EDGE_PX) {
      dy = -AUTO_SCROLL_PX;
    } else if (lastClientY > window.innerHeight - EDGE_PX) {
      dy = AUTO_SCROLL_PX;
    }

    if (dx !== 0 || dy !== 0) {
      const maxScrollX = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
      const maxScrollY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      const nextX = clamp(window.scrollX + dx, 0, maxScrollX);
      const nextY = clamp(window.scrollY + dy, 0, maxScrollY);
      if (nextX !== window.scrollX || nextY !== window.scrollY) {
        window.scrollTo(nextX, nextY);
        setEndFromClient(lastClientX, lastClientY);
      }
      autoScrollRaf = requestAnimationFrame(autoScrollTick);
      return;
    }

    stopAutoScroll();
  };

  const ensureAutoScroll = (): void => {
    if (autoScrollRaf !== null || elementPickMode) {
      return;
    }
    const nearEdge =
      lastClientX < EDGE_PX ||
      lastClientX > window.innerWidth - EDGE_PX ||
      lastClientY < EDGE_PX ||
      lastClientY > window.innerHeight - EDGE_PX;
    if (nearEdge) {
      autoScrollRaf = requestAnimationFrame(autoScrollTick);
    }
  };

  const finishWithRect = (rect: RegionRect): void => {
    cleanup();
    if (rect.width < 4 || rect.height < 4) {
      void browser.runtime.sendMessage({ type: 'REGION_CANCELLED' });
      return;
    }
    void browser.runtime.sendMessage({ type: 'REGION_SELECTED', rect });
  };

  const cleanup = (): void => {
    cancelSelection = undefined;
    stopAutoScroll();
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('keyup', onKeyUp, true);
    window.removeEventListener('mousemove', onMouseMove, true);
    window.removeEventListener('mousedown', onMouseDownCapture, true);
    window.removeEventListener('mouseup', onMouseUp, true);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('wheel', onWheel, true);
    window.removeEventListener('contextmenu', onContextMenu, true);
    removeOverlay();
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      cleanup();
      void browser.runtime.sendMessage({ type: 'REGION_CANCELLED' });
      return;
    }
    if (event.key === 'Control' || event.ctrlKey) {
      enterElementPickMode();
    }
    if (REGION_SCROLL && event.ctrlKey && event.key === 'Shift' && !event.repeat) {
      const outer = outerVerticalRegion(hoveredElement);
      if (outer) {
        widenedFrom ??= pickElementAt(lastClientX, lastClientY);
        widenedTo = outer;
        paintElementSelection(outer);
      }
    }
  };

  const onKeyUp = (event: KeyboardEvent): void => {
    if (event.key === 'Control' || (!event.ctrlKey && elementPickMode)) {
      leaveElementPickMode();
    }
  };

  const onScroll = (): void => {
    if (elementPickMode) {
      refreshElementUnderCursor();
      return;
    }
    if (!dragging || lockedStart === null) {
      return;
    }
    setEndFromClient(lastClientX, lastClientY);
  };

  const onWheel = (event: WheelEvent): void => {
    if (elementPickMode) {
      // 要素選択中もホイールでスクロール可
      return;
    }
    if (!dragging || lockedStart === null) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const maxScrollX = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
    const maxScrollY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    window.scrollTo(
      clamp(window.scrollX + event.deltaX, 0, maxScrollX),
      clamp(window.scrollY + event.deltaY, 0, maxScrollY),
    );
    setEndFromClient(lastClientX, lastClientY);
  };

  const onMouseMove = (event: MouseEvent): void => {
    lastClientX = event.clientX;
    lastClientY = event.clientY;

    if (event.ctrlKey) {
      enterElementPickMode();
    }

    if (elementPickMode) {
      refreshElementUnderCursor();
      return;
    }

    if (!dragging || lockedStart === null) {
      return;
    }
    setEndFromClient(event.clientX, event.clientY);
    ensureAutoScroll();
  };

  const onMouseUp = (event: MouseEvent): void => {
    if (elementPickMode || event.button !== 0) {
      return;
    }
    if (!dragging || lockedStart === null) {
      return;
    }
    dragging = false;
    lastClientX = event.clientX;
    lastClientY = event.clientY;
    setEndFromClient(event.clientX, event.clientY);

    const left = Math.min(lockedStart.x, endPageX);
    const top = Math.min(lockedStart.y, endPageY);
    const width = Math.abs(endPageX - lockedStart.x);
    const height = Math.abs(endPageY - lockedStart.y);
    finishWithRect({
      x: left,
      y: top,
      width,
      height,
      devicePixelRatio: window.devicePixelRatio || 1,
    });
  };

  const onContextMenu = (event: MouseEvent): void => {
    if (!elementPickMode) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    lastClientX = event.clientX;
    lastClientY = event.clientY;
    if (REGION_SCROLL) refreshElementUnderCursor();
    const el = hoveredElement ?? pickElementAt(event.clientX, event.clientY);
    if (REGION_SCROLL && el instanceof HTMLElement && isVerticalRegion(el)) {
      const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
        n.toString(16).padStart(2, '0'),
      ).join('');
      offerRegion(el, token);
      cleanup();
      void browser.runtime.sendMessage({ type: 'REGION_SCROLL_SELECTED', token }).catch(() => {});
      return;
    }
    if (el === null) {
      return;
    }
    const rect = el.getBoundingClientRect();
    finishWithRect(clientRectToPageRect(rect));
  };

  const onMouseDownCapture = (event: MouseEvent): void => {
    if (!elementPickMode) {
      return;
    }
    // 要素選択中はページのクリックを抑止（右クリックは contextmenu で処理）
    if (event.button === 0) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  root.addEventListener('mousedown', (event) => {
    if (elementPickMode || event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    dragging = true;
    lastClientX = event.clientX;
    lastClientY = event.clientY;
    lockedStart = Object.freeze({ x: event.pageX, y: event.pageY });
    endPageX = lockedStart.x;
    endPageY = lockedStart.y;
    paintDragSelection();
  });

  cancelSelection = cleanup;
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('mousemove', onMouseMove, true);
  window.addEventListener('mousedown', onMouseDownCapture, true);
  window.addEventListener('mouseup', onMouseUp, true);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('wheel', onWheel, { capture: true, passive: false });
  window.addEventListener('contextmenu', onContextMenu, true);
  document.documentElement.appendChild(root);
  document.documentElement.appendChild(hint);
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
