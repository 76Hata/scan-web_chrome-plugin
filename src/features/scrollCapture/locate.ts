// Page-side detection of the conversation scroller and of its visible band. These functions run
// inside the tab (bundled into the scroll agent) and return geometry, element references and
// counts; they never read page text.

export const TURN_SELECTOR =
  'section[data-turn], article[data-turn], [data-testid^="conversation-turn-"]';
/** A pinned bar must touch an edge of the scroller within this distance (CSS px). */
const EDGE_PX = 4;

export type ViewRect = { top: number; bottom: number; left: number; right: number };

export const isScroller = (el: Element) =>
  /(auto|scroll|overlay)/.test(getComputedStyle(el).overflowY) &&
  el.scrollHeight > el.clientHeight + 1;

export const isPinned = (el: Element) =>
  ['sticky', 'fixed'].includes(getComputedStyle(el).position);

export const isHiddenElement = (el: Element, cs: CSSStyleDeclaration = getComputedStyle(el)) =>
  cs.display === 'none' ||
  cs.visibility === 'hidden' ||
  cs.visibility === 'collapse' ||
  Number.parseFloat(cs.opacity) < 0.05 ||
  (typeof el.checkVisibility === 'function' &&
    !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));

export const describeScroller = (el: Element | null) =>
  el && {
    tag: el.tagName,
    clientHeight: el.clientHeight,
    scrollHeight: el.scrollHeight,
    scrollTop: Math.round(el.scrollTop),
    overflowY: getComputedStyle(el).overflowY,
    scrollBehavior: getComputedStyle(el).scrollBehavior,
    overflowAnchor: getComputedStyle(el).overflowAnchor,
  };

/**
 * The conversation scroller: the scrolling ancestor of a ChatGPT turn marker, or else the
 * scroller that wins a 7x7 grid vote over the viewport without site-specific selectors.
 */
export function findConversationScroller() {
  const firstTurn = document.querySelector(TURN_SELECTOR);
  let byTurn = null;
  for (
    let el = firstTurn ? firstTurn.parentElement : null;
    el && el !== document.body;
    el = el.parentElement
  ) {
    if (isScroller(el)) {
      byTurn = el;
      break;
    }
  }
  const votes = new Map<HTMLElement, number>();
  const centralRows = new Map<HTMLElement, Set<number>>();
  for (let gx = 1; gx < 8; gx++) {
    for (let gy = 1; gy < 8; gy++) {
      for (const el of document.elementsFromPoint((innerWidth * gx) / 8, (innerHeight * gy) / 8)) {
        if (el instanceof HTMLElement && el.clientHeight >= innerHeight * 0.3 && isScroller(el)) {
          votes.set(el, (votes.get(el) || 0) + 1);
          if (gx >= 4 && gx <= 5) {
            const rows = centralRows.get(el) ?? new Set<number>();
            rows.add(gy);
            centralRows.set(el, rows);
          }
          break;
        }
      }
    }
  }
  let byGrid = null;
  let bestVotes = 0;
  for (const [el, n] of votes) {
    if (n > bestVotes) {
      byGrid = el;
      bestVotes = n;
    }
  }
  const gridEligible = (el: HTMLElement, count: number) => {
    const rect = el.getBoundingClientRect();
    return (
      el !== document.scrollingElement &&
      !el.closest(
        'nav, aside, [role="navigation"], [role="complementary"], dialog, [role="dialog"]',
      ) &&
      Math.min(rect.right, innerWidth) - Math.max(rect.left, 0) >= innerWidth * 0.45 &&
      Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0) >= innerHeight * 0.4 &&
      count >= 9 &&
      (centralRows.get(el)?.size ?? 0) >= 3
    );
  };
  const eligible = [...votes]
    .filter(([el, count]) => gridEligible(el, count))
    .sort((a, b) => b[1] - a[1]);
  const winner = eligible[0];
  const runnerUp = eligible[1];
  const gridCandidate = winner && (!runnerUp || winner[1] - runnerUp[1] >= 4) ? winner[0] : null;
  const selected = byTurn || gridCandidate;
  return {
    scroller: selected instanceof HTMLElement ? selected : null,
    firstTurn,
    report: {
      foundTurnSelector: Boolean(firstTurn),
      byTurnAncestor: describeScroller(byTurn),
      byGrid: byGrid ? { ...describeScroller(byGrid), votes: bestVotes, of: 49 } : null,
      selection: byTurn ? 'turn_ancestor' : gridCandidate ? 'grid' : null,
      sameElement: Boolean(byTurn && byGrid && byTurn === byGrid),
    },
  };
}

/**
 * The visible band of the scroller: rows where the scroller's own content is on top and no
 * pinned bar overlaps. Only short, wide bars touching an edge narrow the band; ancestors of the
 * scroller, hidden layers and full-height overlays are recorded but do not count as bars. Hit
 * testing then removes rows covered by in-flow elements drawn over the scroller (an overlapping
 * composer, an open dialog); layers with pointer-events:none are skipped by the browser.
 */
export function measureVisibleBand(sc: HTMLElement, visible?: ViewRect) {
  const box = sc.getBoundingClientRect();
  const vh = innerHeight;
  const vw = innerWidth;
  const view: ViewRect = visible ?? {
    top: Math.max(0, box.top),
    bottom: Math.min(vh, box.bottom),
    left: Math.max(0, box.left),
    right: Math.min(vw, box.right),
  };
  const viewHeight = view.bottom - view.top;
  const viewWidth = view.right - view.left;
  const scanWebWouldHide = (r: DOMRect, cs: CSSStyleDeclaration) => {
    // Same rules as ScanWeb pageDom.shouldHideForCapture (release 1.0.2).
    if (Number.parseFloat(cs.opacity) < 0.05 || cs.visibility === 'hidden' || cs.display === 'none')
      return false;
    const isTall = r.height >= vh * 0.45;
    if (isTall && r.width < vw * 0.55 && (r.left <= 16 || r.right >= vw - 16)) return false;
    const wideShort = r.width >= vw * 0.35 && r.height < vh * 0.4;
    return (r.top <= 16 && wideShort) || (r.bottom >= vh - 16 && wideShort);
  };
  let pinnedTop = view.top;
  let pinnedBottom = view.bottom;
  const floating = [];
  for (const el of document.querySelectorAll('body *')) {
    const cs = getComputedStyle(el);
    if (cs.position !== 'fixed' && cs.position !== 'sticky') continue;
    const r = el.getBoundingClientRect();
    const top = Math.max(r.top, view.top);
    const bottom = Math.min(r.bottom, view.bottom);
    const width = Math.min(r.right, view.right) - Math.max(r.left, view.left);
    if (r.width <= 2 || r.height <= 2 || bottom <= top || width <= 0) continue;
    let role = 'detached';
    if (el.contains(sc)) role = 'scroller_ancestor';
    else if (isHiddenElement(el, cs)) role = 'hidden';
    else if (width < viewWidth * 0.5) role = 'narrow';
    else if (bottom - top >= viewHeight * 0.5) role = 'overlay';
    else if (r.top <= view.top + EDGE_PX) {
      role = 'top_bar';
      pinnedTop = Math.max(pinnedTop, bottom);
    } else if (r.bottom >= view.bottom - EDGE_PX) {
      role = 'bottom_bar';
      pinnedBottom = Math.min(pinnedBottom, top);
    }
    floating.push({
      tag: el.tagName,
      position: cs.position,
      role,
      insideScroller: sc.contains(el),
      top: Math.round(r.top),
      height: Math.round(r.height),
      width: Math.round(r.width),
      scanWebWouldHide: scanWebWouldHide(r, cs),
    });
  }
  const columnsX = [0.25, 0.5, 0.75].map((f) => view.left + viewWidth * f);
  const rowCount = Math.max(0, Math.floor(viewHeight));
  // Each sample is true (scroller content), false (covered) or null (no element at the point,
  // which happens only at the viewport edge or without hit testing). Null does not narrow the band.
  const hits = Array.from({ length: rowCount }, (_, i) =>
    columnsX.map((x) => {
      const hit = document.elementFromPoint(x, view.top + i + 0.5);
      return hit ? sc.contains(hit) : null;
    }),
  );
  const hitAvailable = hits.some((row) => row.some((sample) => sample !== null));
  const clearRows = hits.map((row) => row.every((sample) => sample !== false));
  const coveredRows = clearRows.filter((clear) => !clear).length;
  let best = { top: pinnedTop, bottom: pinnedTop };
  let runStart: number | null = null;
  for (let i = 0; i <= rowCount; i++) {
    if (i < rowCount && clearRows[i]) {
      runStart ??= i;
      continue;
    }
    if (runStart === null) continue;
    const top = Math.max(view.top + runStart, pinnedTop);
    const bottom = Math.min(i === rowCount ? view.bottom : view.top + i, pinnedBottom);
    if (bottom - top > best.bottom - best.top) best = { top, bottom };
    runStart = null;
  }
  const minBandPx = Math.max(80, viewHeight * 0.2);
  const failure =
    viewHeight <= 1 || viewWidth <= 1
      ? 'scroller_outside_viewport'
      : pinnedBottom - pinnedTop <= 1
        ? 'pinned_bars_cover_scroller'
        : best.bottom - best.top >= minBandPx
          ? null
          : coveredRows >= rowCount * 0.5
            ? 'scroller_covered'
            : 'band_too_small';
  const limit = (edge: number, scrollerEdge: number, pinnedEdge: number) =>
    Math.abs(edge - scrollerEdge) <= 0.5
      ? 'scroller_edge'
      : Math.abs(edge - pinnedEdge) <= 0.5
        ? 'pinned_bar'
        : 'covering_element';
  const band = {
    top: Math.round(best.top),
    bottom: Math.round(best.bottom),
    height: Math.round(best.bottom - best.top),
    valid: failure === null,
    failureReason: failure,
    minHeight: Math.round(minBandPx),
    scrollerVisible: { top: Math.round(view.top), bottom: Math.round(view.bottom) },
    limitedBy: {
      top: limit(best.top, view.top, pinnedTop),
      bottom: limit(best.bottom, view.bottom, pinnedBottom),
    },
    hitTest: {
      available: hitAvailable,
      // Chromium reports a covering element up to about 1 CSS px before its edge.
      precisionPx: 1,
      columns: columnsX.length,
      rows: rowCount,
      coveredRows,
    },
    scrollerLeft: Math.round(box.left),
    scrollerWidth: Math.round(box.width),
  };
  return { box, view, floating, band, failure, top: best.top, bottom: best.bottom };
}
