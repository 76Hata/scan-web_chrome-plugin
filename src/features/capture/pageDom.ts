import type { PageMetrics } from './schema';

export function getPageMetrics(): PageMetrics {
  const doc = document.documentElement;
  const body = document.body;

  return {
    scrollWidth: Math.max(doc.scrollWidth, body?.scrollWidth ?? 0),
    scrollHeight: Math.max(doc.scrollHeight, body?.scrollHeight ?? 0),
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    devicePixelRatio: window.devicePixelRatio || 1,
    scrollX: window.scrollX,
    scrollY: window.scrollY,
  };
}

export async function scrollToPosition(x: number, y: number): Promise<void> {
  window.scrollTo(x, y);
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve());
    });
  });
  await new Promise((resolve) => setTimeout(resolve, 160));
}

const HIDDEN_STYLE_ID = 'scanweb-capture-hide-fixed';
const HIDDEN_ATTR = 'data-scanweb-hidden';

function isFloatingOverlay(element: HTMLElement): boolean {
  const style = getComputedStyle(element);
  const position = style.position;
  if (position !== 'fixed' && position !== 'sticky') {
    return false;
  }

  const rect = element.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) {
    return false;
  }

  if (Number.parseFloat(style.opacity) < 0.05) {
    return false;
  }
  if (style.visibility === 'hidden' || style.display === 'none') {
    return false;
  }

  return true;
}

/**
 * 縦スクロール結合の継ぎ目になる上／下の固定バーだけ隠す対象か。
 * （左メニュー合成は副作用が大きいため行わない）
 */
export function shouldHideForCapture(element: HTMLElement): boolean {
  if (!isFloatingOverlay(element)) {
    return false;
  }

  const rect = element.getBoundingClientRect();
  const vh = window.innerHeight;
  const vw = window.innerWidth;
  if (vh < 1 || vw < 1) {
    return false;
  }

  // 左右の高いパネルは本文レイアウトを崩しやすいので触らない
  const isTall = rect.height >= vh * 0.45;
  const hugsLeft = rect.left <= 16;
  const hugsRight = rect.right >= vw - 16;
  const isNarrowerThanHalf = rect.width < vw * 0.55;
  if (isTall && isNarrowerThanHalf && (hugsLeft || hugsRight)) {
    return false;
  }

  const isWide = rect.width >= vw * 0.35;
  const isShort = rect.height < vh * 0.4;
  const isTopBar = rect.top <= 16 && isShort && isWide;
  const isBottomBar = rect.bottom >= vh - 16 && isShort && isWide;
  return isTopBar || isBottomBar;
}

function hideElement(element: HTMLElement): void {
  if (element.hasAttribute(HIDDEN_ATTR)) {
    return;
  }
  element.setAttribute(HIDDEN_ATTR, '1');
  element.setAttribute('data-scanweb-prev-visibility', element.style.visibility);
  element.setAttribute('data-scanweb-prev-opacity', element.style.opacity);
  // display:none はレイアウトを崩すので使わない
  element.style.setProperty('visibility', 'hidden', 'important');
  element.style.setProperty('opacity', '0', 'important');
}

export function preparePageForCapture(): void {
  if (document.getElementById(HIDDEN_STYLE_ID) === null) {
    const style = document.createElement('style');
    style.id = HIDDEN_STYLE_ID;
    style.textContent = `
      [${HIDDEN_ATTR}="1"] {
        visibility: hidden !important;
        opacity: 0 !important;
        pointer-events: none !important;
      }
    `;
    document.documentElement.appendChild(style);
  }

  const candidates = document.querySelectorAll<HTMLElement>('body *');
  for (const element of candidates) {
    if (shouldHideForCapture(element)) {
      hideElement(element);
    }
  }
}

export function restorePageAfterCapture(): void {
  document.querySelectorAll<HTMLElement>(`[${HIDDEN_ATTR}="1"]`).forEach((element) => {
    const prevVisibility = element.getAttribute('data-scanweb-prev-visibility') ?? '';
    const prevOpacity = element.getAttribute('data-scanweb-prev-opacity') ?? '';
    element.style.visibility = prevVisibility;
    element.style.opacity = prevOpacity;
    element.removeAttribute(HIDDEN_ATTR);
    element.removeAttribute('data-scanweb-prev-visibility');
    element.removeAttribute('data-scanweb-prev-opacity');
    element.removeAttribute('data-scanweb-prev-display');
  });
  document.getElementById(HIDDEN_STYLE_ID)?.remove();
}
