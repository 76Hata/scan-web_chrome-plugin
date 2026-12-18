let shield: HTMLElement | null = null;

export function addCaptureShield() {
  const overlay = document.createElement('div');
  overlay.style.cssText =
    'all: initial !important; position: fixed !important; inset: 0 !important; ' +
    'z-index: 2147483647 !important; pointer-events: auto !important;';
  overlay.setAttribute('aria-hidden', 'true');
  const suppress = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
  };
  for (const type of ['pointerdown', 'click', 'contextmenu', 'wheel']) {
    overlay.addEventListener(type, suppress, { passive: false });
  }
  document.documentElement.append(overlay);
  shield = overlay;
  return () => {
    overlay.remove();
    if (shield === overlay) shield = null;
  };
}

export function captureHitAt(x: number, y: number) {
  return shield
    ? (document.elementsFromPoint(x, y).find((el) => el !== shield) ?? null)
    : document.elementFromPoint(x, y);
}
