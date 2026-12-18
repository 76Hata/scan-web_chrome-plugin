import { isHiddenElement } from './locate';

// Floating elements that would repeat in every frame of the visible band. Elements drawn over
// the band that do not scroll with the content are hidden; sticky elements inside the scroller
// are made static so they appear once at their place in the flow. Bars that define the band
// (they never overlap it) are left alone. Every change is an inline style that is put back on
// restore.

export type FloatingAction = 'keep' | 'hide' | 'unstick';

export type FloatingInfo = {
  position: string;
  insideScroller: boolean;
  containsScroller: boolean;
  hidden: boolean;
  /** For absolute elements: the containing block is the scroller or inside it. */
  scrollsWithContent: boolean;
  rect: { top: number; bottom: number; left: number; right: number };
};

export type BandArea = {
  top: number;
  bottom: number;
  left: number;
  right: number;
  /** Visible part of the scroller, used to recognise bars pinned to its edges. */
  viewTop: number;
  viewBottom: number;
};

const EDGE_PX = 4;

export function classifyFloating(
  info: FloatingInfo,
  area: BandArea,
): { action: FloatingAction; reason: string } {
  const { position, rect } = info;
  if (info.containsScroller) return { action: 'keep', reason: 'scroller_ancestor' };
  if (info.hidden) return { action: 'keep', reason: 'hidden' };
  if (position !== 'fixed' && position !== 'sticky' && position !== 'absolute') {
    return { action: 'keep', reason: 'in_flow' };
  }
  const overlapsBand =
    rect.bottom > area.top &&
    rect.top < area.bottom &&
    rect.right > area.left &&
    rect.left < area.right;
  if (position === 'sticky' && info.insideScroller) {
    const visible = rect.bottom > area.viewTop && rect.top < area.viewBottom;
    const atEdge = rect.top <= area.viewTop + EDGE_PX || rect.bottom >= area.viewBottom - EDGE_PX;
    if (visible && atEdge && !overlapsBand) return { action: 'keep', reason: 'band_bar' };
    return { action: 'unstick', reason: 'sticky_in_content' };
  }
  if (position === 'absolute' && info.scrollsWithContent) {
    return { action: 'keep', reason: 'scrolls_with_content' };
  }
  return overlapsBand
    ? { action: 'hide', reason: `${position}_over_band` }
    : { action: 'keep', reason: 'outside_band' };
}

type Saved = { el: HTMLElement; props: Array<[string, string, string]> };

export function createFloatingGuard(sc: HTMLElement, area: BandArea) {
  const saved: Saved[] = [];
  const touched = new WeakSet<Element>();
  const seenInside = new WeakSet<Element>();
  const counts: Record<string, number> = {};
  let scanned = 0;

  const apply = (el: HTMLElement, action: FloatingAction, reason: string) => {
    const props: Array<[string, string]> =
      action === 'hide'
        ? [
            ['visibility', 'hidden'],
            ['opacity', '0'],
          ]
        : [['position', 'static']];
    saved.push({
      el,
      props: props.map(([name]) => [
        name,
        el.style.getPropertyValue(name),
        el.style.getPropertyPriority(name),
      ]),
    });
    for (const [name, value] of props) el.style.setProperty(name, value, 'important');
    touched.add(el);
    counts[reason] = (counts[reason] ?? 0) + 1;
  };

  const inspect = (el: Element) => {
    if (!(el instanceof HTMLElement) || touched.has(el)) return;
    const cs = getComputedStyle(el);
    if (cs.position !== 'fixed' && cs.position !== 'sticky' && cs.position !== 'absolute') return;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    const insideScroller = sc.contains(el);
    const parent = el.offsetParent;
    const { action, reason } = classifyFloating(
      {
        position: cs.position,
        insideScroller,
        containsScroller: el.contains(sc),
        hidden: isHiddenElement(el, cs),
        scrollsWithContent: parent !== null && (parent === sc || sc.contains(parent)),
        rect: r,
      },
      area,
    );
    if (action !== 'keep') apply(el, action, reason);
  };

  /**
   * Inspects every element outside the scroller (their state can change while scrolling, such
   * as a "scroll to bottom" button) and the elements inside it that were not seen before.
   */
  const scan = () => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, {
      acceptNode: (node) => (node === sc ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      scanned += 1;
      inspect(node as Element);
    }
    const inside = sc.getElementsByTagName('*');
    for (let i = 0; i < inside.length; i++) {
      const el = inside[i]!;
      if (seenInside.has(el)) continue;
      seenInside.add(el);
      scanned += 1;
      inspect(el);
    }
  };

  const restore = () => {
    let restored = 0;
    for (let i = saved.length - 1; i >= 0; i--) {
      const { el, props } = saved[i]!;
      for (const [name, value, priority] of props) {
        if (value) el.style.setProperty(name, value, priority);
        else el.style.removeProperty(name);
      }
      restored += 1;
    }
    saved.length = 0;
    return restored;
  };

  return {
    scan,
    restore,
    stats: () => ({
      hidden: Object.entries(counts)
        .filter(([reason]) => reason.endsWith('_over_band'))
        .reduce((sum, [, n]) => sum + n, 0),
      unstuck: counts.sticky_in_content ?? 0,
      byReason: { ...counts },
      scannedElements: scanned,
    }),
  };
}
