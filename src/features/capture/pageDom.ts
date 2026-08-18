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

  // 画面にほとんど見えないものは除外対象外
  const rect = element.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) {
    return false;
  }

  return true;
}

function isLikelyPageChrome(element: HTMLElement): boolean {
  if (!isFloatingOverlay(element)) {
    return false;
  }

  const tag = element.tagName.toLowerCase();
  if (tag === 'header' || tag === 'nav') {
    return true;
  }

  const role = element.getAttribute('role');
  return role === 'banner' || role === 'navigation';
}

function hideElement(element: HTMLElement): void {
  if (element.hasAttribute(HIDDEN_ATTR)) {
    return;
  }
  element.setAttribute(HIDDEN_ATTR, '1');
  element.setAttribute('data-scanweb-prev-display', element.style.display);
  element.setAttribute('data-scanweb-prev-visibility', element.style.visibility);
  element.setAttribute('data-scanweb-prev-opacity', element.style.opacity);
  element.style.setProperty('display', 'none', 'important');
  element.style.setProperty('visibility', 'hidden', 'important');
  element.style.setProperty('opacity', '0', 'important');
}

export function preparePageForCapture(): void {
  if (document.getElementById(HIDDEN_STYLE_ID) === null) {
    const style = document.createElement('style');
    style.id = HIDDEN_STYLE_ID;
    style.textContent = `
      [${HIDDEN_ATTR}="1"] {
        display: none !important;
        visibility: hidden !important;
        opacity: 0 !important;
        pointer-events: none !important;
      }
    `;
    document.documentElement.appendChild(style);
  }

  const candidates = document.querySelectorAll<HTMLElement>('body *');
  for (const element of candidates) {
    if (isFloatingOverlay(element) || isLikelyPageChrome(element)) {
      hideElement(element);
    }
  }
}

export function restorePageAfterCapture(): void {
  document.querySelectorAll<HTMLElement>(`[${HIDDEN_ATTR}="1"]`).forEach((element) => {
    const prevDisplay = element.getAttribute('data-scanweb-prev-display') ?? '';
    const prevVisibility = element.getAttribute('data-scanweb-prev-visibility') ?? '';
    const prevOpacity = element.getAttribute('data-scanweb-prev-opacity') ?? '';
    element.style.display = prevDisplay;
    element.style.visibility = prevVisibility;
    element.style.opacity = prevOpacity;
    element.removeAttribute(HIDDEN_ATTR);
    element.removeAttribute('data-scanweb-prev-display');
    element.removeAttribute('data-scanweb-prev-visibility');
    element.removeAttribute('data-scanweb-prev-opacity');
  });
  document.getElementById(HIDDEN_STYLE_ID)?.remove();
}
