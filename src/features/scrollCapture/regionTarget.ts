const handoffMs = 30_000;

type SelectedRegion = { el: HTMLElement; token: string; href: string };
const scope = globalThis as typeof globalThis & { scanWebSelectedRegion?: SelectedRegion };

export function isVerticalRegion(el: Element | null): boolean {
  return (
    el instanceof HTMLElement &&
    el.isConnected &&
    el.getRootNode() === document &&
    !el.shadowRoot &&
    !el.matches('iframe, textarea, select') &&
    el !== document.documentElement &&
    el !== document.body &&
    el.clientHeight > 0 &&
    el.scrollHeight - el.clientHeight > 1 &&
    /^(auto|scroll|overlay)$/.test(getComputedStyle(el).overflowY)
  );
}

export function outerVerticalRegion(el: Element | null): HTMLElement | null {
  for (let parent = el?.parentElement; parent; parent = parent.parentElement) {
    if (isVerticalRegion(parent)) return parent;
  }
  return null;
}

export function offerRegion(el: HTMLElement, token: string) {
  const selected = { el, token, href: location.href };
  scope.scanWebSelectedRegion = selected;
  setTimeout(() => {
    if (scope.scanWebSelectedRegion === selected) delete scope.scanWebSelectedRegion;
  }, handoffMs);
}

export function takeRegion(token: string) {
  const selected = scope.scanWebSelectedRegion;
  if (!selected || selected.token !== token) return null;
  delete scope.scanWebSelectedRegion;
  return selected.href === location.href && isVerticalRegion(selected.el) ? selected.el : null;
}

function clientBox(el: HTMLElement) {
  const box = el.getBoundingClientRect();
  const top = box.top + el.clientTop;
  const left = box.left + el.clientLeft;
  return { top, left, bottom: top + el.clientHeight, right: left + el.clientWidth };
}

export function visibleRegion(el: HTMLElement) {
  const bounds = clientBox(el);
  const view = {
    top: Math.max(0, bounds.top),
    left: Math.max(0, bounds.left),
    right: Math.min(innerWidth, bounds.right),
    bottom: Math.min(innerHeight, bounds.bottom),
  };
  for (
    let parent = el.parentElement;
    parent && parent !== document.body;
    parent = parent.parentElement
  ) {
    const { overflowX, overflowY } = getComputedStyle(parent);
    const clip = clientBox(parent);
    if (overflowX !== 'visible') {
      view.left = Math.max(view.left, clip.left);
      view.right = Math.min(view.right, clip.right);
    }
    if (overflowY !== 'visible') {
      view.top = Math.max(view.top, clip.top);
      view.bottom = Math.min(view.bottom, clip.bottom);
    }
  }
  return {
    view,
    clipped:
      el.scrollWidth - el.clientWidth > 1 ||
      view.top !== bounds.top ||
      view.left !== bounds.left ||
      view.bottom !== bounds.bottom ||
      view.right !== bounds.right,
  };
}
