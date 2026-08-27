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

export type FixedChromeKind = 'side-left' | 'side-right' | 'top' | 'bottom' | 'other';

/** ビューポート座標の固定／追従 UI */
export type FixedChromeRegion = {
  x: number;
  y: number;
  width: number;
  height: number;
  kind: FixedChromeKind;
};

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

  // ほぼ透明なものは無視
  if (Number.parseFloat(style.opacity) < 0.05) {
    return false;
  }
  if (style.visibility === 'hidden' || style.display === 'none') {
    return false;
  }

  return true;
}

function classifyChrome(rect: DOMRect, vw: number, vh: number): FixedChromeKind {
  const isTall = rect.height >= vh * 0.45;
  const isNarrowerThanHalf = rect.width < vw * 0.55;
  const hugsLeft = rect.left <= 16;
  const hugsRight = rect.right >= vw - 16;
  if (isTall && isNarrowerThanHalf && hugsLeft) {
    return 'side-left';
  }
  if (isTall && isNarrowerThanHalf && hugsRight) {
    return 'side-right';
  }

  const isWide = rect.width >= vw * 0.35;
  const isShort = rect.height < vh * 0.4;
  if (rect.top <= 16 && isShort && isWide) {
    return 'top';
  }
  if (rect.bottom >= vh - 16 && isShort && isWide) {
    return 'bottom';
  }
  return 'other';
}

/** 現在のビューポート上の fixed/sticky 領域を収集する */
export function collectFixedChrome(): FixedChromeRegion[] {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (vw < 1 || vh < 1) {
    return [];
  }

  const regions: FixedChromeRegion[] = [];
  const candidates = document.querySelectorAll<HTMLElement>('body *');
  for (const element of candidates) {
    if (!isFloatingOverlay(element)) {
      continue;
    }
    const rect = element.getBoundingClientRect();
    // ビューポート外は除外
    if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= vw || rect.top >= vh) {
      continue;
    }
    const x = Math.max(0, rect.left);
    const y = Math.max(0, rect.top);
    const right = Math.min(vw, rect.right);
    const bottom = Math.min(vh, rect.bottom);
    const width = right - x;
    const height = bottom - y;
    if (width < 2 || height < 2) {
      continue;
    }
    regions.push({
      x,
      y,
      width,
      height,
      kind: classifyChrome(rect, vw, vh),
    });
  }

  return mergeChromeRegions(regions);
}

/** 包含関係のある領域をまとめ、描画穴を減らす */
export function mergeChromeRegions(regions: FixedChromeRegion[]): FixedChromeRegion[] {
  if (regions.length <= 1) {
    return regions;
  }

  const sorted = [...regions].sort(
    (a, b) => b.width * b.height - a.width * a.height || a.x - b.x || a.y - b.y,
  );
  const kept: FixedChromeRegion[] = [];
  for (const region of sorted) {
    const contained = kept.some(
      (parent) =>
        region.x >= parent.x - 1 &&
        region.y >= parent.y - 1 &&
        region.x + region.width <= parent.x + parent.width + 1 &&
        region.y + region.height <= parent.y + parent.height + 1,
    );
    if (!contained) {
      kept.push(region);
    }
  }
  return kept;
}

/**
 * @deprecated 結合時に固定 UI を合成する方式へ移行。互換のため残す。
 * 上／下バーのみ true（単体テスト用）。
 */
export function shouldHideForCapture(element: HTMLElement): boolean {
  if (!isFloatingOverlay(element)) {
    return false;
  }
  const rect = element.getBoundingClientRect();
  const kind = classifyChrome(rect, window.innerWidth, window.innerHeight);
  return kind === 'top' || kind === 'bottom';
}

const HIDDEN_STYLE_ID = 'scanweb-capture-hide-fixed';
const HIDDEN_ATTR = 'data-scanweb-hidden';

function hideElement(element: HTMLElement): void {
  if (element.hasAttribute(HIDDEN_ATTR)) {
    return;
  }
  element.setAttribute(HIDDEN_ATTR, '1');
  element.setAttribute('data-scanweb-prev-visibility', element.style.visibility);
  element.setAttribute('data-scanweb-prev-opacity', element.style.opacity);
  // display:none はレイアウトを崩すので使わない（fixed 以外の sticky 対策）
  element.style.setProperty('visibility', 'hidden', 'important');
  element.style.setProperty('opacity', '0', 'important');
}

/**
 * コンテンツタイル用: 固定 UI を非表示にして継ぎ目・重複を防ぐ。
 * 外観用の固定 UI は別ショットから合成する。
 */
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
    if (isFloatingOverlay(element)) {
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
