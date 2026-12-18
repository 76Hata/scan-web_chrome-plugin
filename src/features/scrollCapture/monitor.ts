import { captureHitAt } from './captureShield';
import { hashText } from './viewRestore';

// Change monitor for the scroller during capture. It counts DOM changes (nodes, text, image
// sources), size changes of the elements shown in the band and scroll movements, and answers
// two questions: has rendering settled, and did anything change since a given mark. It keeps
// counts and element references only.

export type Band = { top: number; bottom: number; left: number; right: number };

export type MonitorMark = {
  all: number;
  band: number;
  scrollTop: number;
  scrollHeight: number;
  probeTop: number | null;
  visibleSample: string;
};

export type MonitorChanges = {
  all: number;
  band: number;
  scrollMovedPx: number;
  heightDeltaPx: number;
  probeMovedPx: number | null;
  visibleContentChanged: boolean;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const nextFrame = () =>
  new Promise<void>((resolve) => {
    // rAF stops in hidden tabs; the timeout keeps the wait bounded there.
    const timer = setTimeout(resolve, 100);
    requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve();
    });
  });

export function createChangeMonitor(sc: HTMLElement, band: Band) {
  let all = 0;
  let inBand = 0;
  let lastChangeAt = performance.now();
  const totals = { mutations: 0, mutationsInBand: 0, resizes: 0, resizesInBand: 0 };
  const intersectsBand = (r: DOMRect) =>
    r.bottom > band.top && r.top < band.bottom && r.right > band.left && r.left < band.right;
  const record = (rect: DOMRect | null, kind: 'mutation' | 'resize') => {
    all += 1;
    lastChangeAt = performance.now();
    const hit = rect !== null && intersectsBand(rect);
    if (hit) inBand += 1;
    if (kind === 'mutation') {
      totals.mutations += 1;
      if (hit) totals.mutationsInBand += 1;
    } else {
      totals.resizes += 1;
      if (hit) totals.resizesInBand += 1;
    }
  };

  const mo = new MutationObserver((list) => {
    for (const m of list) {
      const target = m.target instanceof Element ? m.target : m.target.parentElement;
      record(target?.isConnected ? target.getBoundingClientRect() : null, 'mutation');
    }
  });

  // Sizes are compared with the size recorded when observation started, so the initial
  // callback of ResizeObserver is not counted as a change.
  const sizes = new WeakMap<Element, string>();
  const observed = new Set<Element>();
  const sizeOf = (el: Element) => {
    const r = el.getBoundingClientRect();
    return `${Math.round(r.width * 2)}x${Math.round(r.height * 2)}`;
  };
  const ro = new ResizeObserver((entries) => {
    for (const e of entries) {
      if (!e.target.isConnected) continue;
      const size = sizeOf(e.target);
      if (sizes.get(e.target) === size) continue;
      sizes.set(e.target, size);
      record(e.target.getBoundingClientRect(), 'resize');
    }
  });
  const observe = (el: Element) => {
    if (observed.has(el)) return;
    observed.add(el);
    sizes.set(el, sizeOf(el));
    ro.observe(el);
  };
  /** Observes the elements between the scroller and sample points of the band. */
  const observeBand = () => {
    for (const el of observed) {
      if (!el.isConnected) {
        ro.unobserve(el);
        observed.delete(el);
      }
    }
    observe(sc);
    const width = band.right - band.left;
    const height = band.bottom - band.top;
    for (const fx of [0.2, 0.5, 0.8]) {
      for (const fy of [0.1, 0.35, 0.65, 0.9]) {
        let el = captureHitAt(band.left + width * fx, band.top + height * fy);
        for (; el && el !== sc && sc.contains(el); el = el.parentElement) observe(el);
      }
    }
  };

  /** Top of an element near the middle of the band; it moves when content shifts. */
  let probe: Element | null = null;
  const probeTop = () => {
    if (!probe?.isConnected) {
      const hit = captureHitAt((band.left + band.right) / 2, (band.top + band.bottom) / 2);
      probe = hit && hit !== sc && sc.contains(hit) ? hit : null;
    }
    return probe ? probe.getBoundingClientRect().top : null;
  };

  const start = () => {
    mo.observe(sc, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src', 'srcset', 'hidden', 'open'],
    });
    observeBand();
  };

  const visibleSample = () => {
    const samples: string[] = [];
    for (const fx of [0.25, 0.5, 0.75]) {
      for (const fy of [0.15, 0.35, 0.55, 0.75, 0.9]) {
        const hit = captureHitAt(
          band.left + (band.right - band.left) * fx,
          band.top + (band.bottom - band.top) * fy,
        );
        if (!hit || !sc.contains(hit) || hit === sc) {
          samples.push('');
          continue;
        }
        const directText = Array.from(hit.childNodes)
          .filter((node) => node.nodeType === Node.TEXT_NODE)
          .map((node) => (node.nodeValue ?? '').slice(0, 512))
          .join('');
        const rect = hit.getBoundingClientRect();
        samples.push(`${hit.tagName}:${Math.round(rect.top * 2)}:${hashText(directText)}`);
      }
    }
    return samples.join('|');
  };

  const pixelsPending = () =>
    document.fonts.status === 'loading' ||
    Array.from(sc.querySelectorAll('img')).some(
      (image) => !image.complete && intersectsBand(image.getBoundingClientRect()),
    );

  const mark = (): MonitorMark => {
    probe = null;
    return {
      all,
      band: inBand,
      scrollTop: sc.scrollTop,
      scrollHeight: sc.scrollHeight,
      probeTop: probeTop(),
      visibleSample: visibleSample(),
    };
  };

  const since = (m: MonitorMark): MonitorChanges => {
    // Pending observer records are delivered before the comparison.
    const pending = mo.takeRecords();
    for (const r of pending) {
      const target = r.target instanceof Element ? r.target : r.target.parentElement;
      record(target?.isConnected ? target.getBoundingClientRect() : null, 'mutation');
    }
    const now = probe?.isConnected ? probe.getBoundingClientRect().top : null;
    return {
      all: all - m.all,
      band: inBand - m.band,
      scrollMovedPx: Math.abs(sc.scrollTop - m.scrollTop),
      heightDeltaPx: sc.scrollHeight - m.scrollHeight,
      visibleContentChanged: m.visibleSample !== visibleSample(),
      probeMovedPx: m.probeTop === null || now === null ? null : Math.abs(now - m.probeTop),
    };
  };

  /**
   * Waits until the band has had no DOM or size change and the scroll height, scroll position
   * and a sample element have not moved for `quietMs`. Changes outside the band do not delay
   * the result. Returns `settled: false` when `maxMs` passes first.
   */
  const waitQuiet = async ({ quietMs, maxMs }: { quietMs: number; maxMs: number }) => {
    const started = performance.now();
    let stableSince = performance.now();
    let last = '';
    let bandSeen = inBand;
    observeBand();
    await nextFrame();
    while (performance.now() - started < maxMs) {
      await nextFrame();
      await sleep(16);
      mo.takeRecords().forEach((r) => {
        const target = r.target instanceof Element ? r.target : r.target.parentElement;
        record(target?.isConnected ? target.getBoundingClientRect() : null, 'mutation');
      });
      const top = probeTop();
      const signature = `${sc.scrollTop}:${top === null ? '' : Math.round(top * 2)}:${visibleSample()}`;
      if (signature !== last || inBand !== bandSeen) {
        last = signature;
        bandSeen = inBand;
        stableSince = performance.now();
        observeBand();
        continue;
      }
      if (pixelsPending()) {
        stableSince = performance.now();
      } else if (performance.now() - stableSince >= quietMs) {
        return { settled: true, waitedMs: Math.round(performance.now() - started) };
      }
    }
    return { settled: false, waitedMs: Math.round(performance.now() - started) };
  };

  const stop = () => {
    mo.disconnect();
    ro.disconnect();
    observed.clear();
  };

  return {
    start,
    stop,
    mark,
    since,
    waitQuiet,
    observeBand,
    pixelsPending,
    totals: () => ({ ...totals }),
    msSinceLastChange: () => Math.round(performance.now() - lastChangeAt),
    changeCount: () => all,
  };
}
