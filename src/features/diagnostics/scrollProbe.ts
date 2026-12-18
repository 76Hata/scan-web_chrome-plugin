import {
  TURN_SELECTOR,
  findConversationScroller,
  isPinned,
  isScroller,
  measureVisibleBand,
} from '@/features/scrollCapture/locate';
import { restoreView, snapshotView, type Restoration } from '@/features/scrollCapture/viewRestore';

// Runs in the tab as part of the bundled scroll agent (`entrypoints/scroll-agent.ts`).
export async function runScrollProbe(
  quietWindowMs = 3000,
  gapMs = 450,
  limitMs = 480000,
  expectedFingerprint?: string,
) {
  const PROBE_VERSION = 6;
  const MESSAGE_SELECTOR = '[data-message-id], [data-message-author-role]';
  const started = performance.now();
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const outermost = (root: Element, selector: string) =>
    Array.from(root.querySelectorAll(selector)).filter(
      (el) => !el.parentElement?.closest(selector),
    );
  let blockSource: 'turn_marker' | 'message_marker' | 'structural' | 'none' = 'none';
  const pct = (arr: number[], p: number) => {
    if (arr.length === 0) return null;
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? null;
  };
  // Keys stay inside the page; the report only contains counts derived from them.
  const turnKey = (t: Element) => {
    if (blockSource !== 'turn_marker' && blockSource !== 'message_marker') return '';
    const msg = t.matches('[data-message-id]') ? t : t.querySelector('[data-message-id]');
    return (
      t.getAttribute('data-turn-id') ||
      (msg && msg.getAttribute('data-message-id')) ||
      t.getAttribute('data-testid') ||
      ''
    );
  };
  const elapsedSec = () => Math.round((performance.now() - started) / 100) / 10;
  const doc = document.documentElement;
  if (location.origin !== 'https://chatgpt.com' || !/^\/c\/[^/]+/.test(location.pathname)) {
    return { probeVersion: PROBE_VERSION, status: 'unsupported_page' };
  }
  const initialHref = location.href;
  const matchesTarget = () => location.href === initialHref;
  if (expectedFingerprint) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(initialHref));
    const fingerprint = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    if (fingerprint !== expectedFingerprint || !matchesTarget()) {
      return { probeVersion: PROBE_VERSION, status: 'target_changed' };
    }
  }
  const report = {
    probeVersion: PROBE_VERSION,
    devicePixelRatio: window.devicePixelRatio,
    viewport: { width: innerWidth, height: innerHeight },
    window: {
      docScrollHeight: doc.scrollHeight,
      windowScrolls: doc.scrollHeight > innerHeight + 4,
    },
  };

  // 1. Scroll container: (a) ancestor of a turn, (b) generic grid vote (no site selectors).
  const { scroller, report: scrollerReport } = findConversationScroller();
  if (!scroller) {
    return {
      ...report,
      scroller: scrollerReport,
      status: 'no_conversation_scroller',
      elapsedSec: elapsedSec(),
    };
  }
  const sc = scroller;
  const state = globalThis as typeof globalThis & { scanWebScrollProbeRunning?: boolean };
  if (state.scanWebScrollProbeRunning)
    return { probeVersion: PROBE_VERSION, status: 'already_running' };

  // 2. Conversation blocks: turn markers, then message markers, then repeated siblings.
  type Column = { el: Element; tag: string; depth: number };
  type TraceRow = {
    depth: number;
    children: number;
    topTag?: string;
    topTagCount?: number;
    tallestShare?: number;
    decision: string;
  };
  // Children in layout order: display:contents wrappers are flattened, and an element without
  // light children contributes the children of its open shadow root.
  const childrenOf = (el: Element): Element[] => {
    const kids =
      el.children.length === 0 && el.shadowRoot
        ? Array.from(el.shadowRoot.children)
        : Array.from(el.children);
    return kids.flatMap((c) => (getComputedStyle(c).display === 'contents' ? childrenOf(c) : [c]));
  };
  const flowChildren = (el: Element) =>
    childrenOf(el).filter((c) => !isPinned(c) && c.getBoundingClientRect().height > 0);
  const findColumn = (trace?: TraceRow[]): Column | null => {
    let node: Element = sc;
    for (let depth = 0; depth < 24; depth++) {
      const kids = flowChildren(node);
      if (kids.length === 0) {
        trace?.push({ depth, children: 0, decision: 'no_flow_children' });
        return null;
      }
      let total = 0;
      let tallest = { el: node, height: -1 };
      const tags = new Map<string, number>();
      for (const kid of kids) {
        const height = kid.getBoundingClientRect().height;
        total += height;
        if (height > tallest.height) tallest = { el: kid, height };
        tags.set(kid.tagName, (tags.get(kid.tagName) ?? 0) + 1);
      }
      let tag = '';
      let same = 0;
      for (const [name, n] of tags) {
        if (n > same) [tag, same] = [name, n];
      }
      const hasChildren = childrenOf(tallest.el).length > 0;
      const dominant = tallest.height >= total * 0.8 && hasChildren;
      const found = !dominant && same >= 3 && same >= kids.length * 0.6;
      const decision = found ? 'column' : hasChildren ? 'descend' : 'leaf_without_children';
      trace?.push({
        depth,
        children: kids.length,
        topTag: tag,
        topTagCount: same,
        tallestShare: total > 0 ? Math.round((tallest.height / total) * 100) / 100 : 0,
        decision,
      });
      if (found) return { el: node, tag, depth };
      if (!hasChildren) return null;
      node = tallest.el;
    }
    trace?.push({ depth: 24, children: 0, decision: 'depth_limit' });
    return null;
  };
  const columnBlocks = (col: Column) =>
    flowChildren(col.el).filter((child) => child.tagName === col.tag);
  const markerTurns = outermost(sc, TURN_SELECTOR).length;
  const messageMarkers = outermost(sc, MESSAGE_SELECTOR).length;
  const structuralTrace: TraceRow[] = [];
  const structural = findColumn(structuralTrace);
  blockSource = markerTurns
    ? 'turn_marker'
    : messageMarkers
      ? 'message_marker'
      : structural
        ? 'structural'
        : 'none';
  let column = blockSource === 'structural' ? structural : null;
  const markerSelector = blockSource === 'turn_marker' ? TURN_SELECTOR : MESSAGE_SELECTOR;
  const turns = (): Element[] => {
    if (blockSource === 'turn_marker' || blockSource === 'message_marker')
      return outermost(sc, markerSelector);
    if (blockSource === 'structural' && !column?.el.isConnected) column = findColumn();
    return column ? columnBlocks(column) : [];
  };
  const turnDetection = {
    source: blockSource,
    turnMarkers: markerTurns,
    messageMarkers,
    structuralBlocks: structural ? columnBlocks(structural).length : 0,
    structuralTag: structural?.tag ?? null,
    structuralDepth: structural?.depth ?? null,
    structuralTrace,
    // Markers outside the scroller indicate that another element holds the conversation.
    turnMarkersInDocument: outermost(document.documentElement, TURN_SELECTOR).length,
    messageMarkersInDocument: outermost(document.documentElement, MESSAGE_SELECTOR).length,
  };
  // Shape of the scroller subtree (counts only); computed styles are read for at most 60000 nodes.
  const domShape = () => {
    const all = sc.getElementsByTagName('*');
    const shape = {
      elements: all.length,
      openShadowRoots: 0,
      displayContents: 0,
      contentVisibilityAuto: 0,
      scanned: Math.min(all.length, 60000),
    };
    for (let i = 0; i < shape.scanned; i++) {
      const el = all[i]!;
      if (el.shadowRoot) shape.openShadowRoots += 1;
      const cs = getComputedStyle(el);
      if (cs.display === 'contents') shape.displayContents += 1;
      if (cs.contentVisibility === 'auto' || cs.contentVisibility === 'hidden')
        shape.contentVisibilityAuto += 1;
    }
    return shape;
  };
  const domAtStart = domShape();

  // 3. Visible band: rows where the scroller's own content is on top and no pinned bar overlaps.
  const {
    box,
    view,
    floating,
    band,
    failure: bandFailure,
    top: bandTop,
    bottom: bandBottom,
  } = measureVisibleBand(sc);
  const viewWidth = view.right - view.left;
  // The anchor for restoring uses the band, or the visible scroller when no band exists.
  const refTop = bandFailure ? view.top : bandTop;
  const refBottom = bandFailure ? view.bottom : bandBottom;

  // 4. Content kinds present in the mounted DOM (counts only).
  const count = (sel: string) => sc.querySelectorAll(sel).length;
  const contentAtStart = {
    mountedTurns: turns().length,
    img: count('img'),
    imgLazy: count('img[loading="lazy"]'),
    pre: count('pre'),
    table: count('table'),
    svg: count('svg'),
    canvas: count('canvas'),
    katex: count('.katex'),
    iframe: count('iframe'),
    video: count('video'),
    innerScrollers: Array.from(sc.querySelectorAll('*')).filter((el) => isScroller(el)).length,
  };

  // Without identifiers, a block is identified by its offset in the scrolled content.
  const blockKey = (t: Element) =>
    blockSource === 'structural'
      ? `@${Math.round(t.getBoundingClientRect().top - box.top + sc.scrollTop)}`
      : turnKey(t);
  // Restore anchor: the first turn visible at the reference top, or bottom-pinned at the end.
  const viewSnapshot = snapshotView({
    scroller: sc,
    view,
    refTop,
    refBottom,
    blocks: turns,
    keyOf: blockKey,
  });
  const startTop = viewSnapshot.startTop;
  let scrollStarted = false;
  const move = (top: number) => {
    scrollStarted = true;
    sc.scrollTo({ top, behavior: 'instant' });
  };
  const TARGET_CHANGED = new Error('target_changed');
  const NO_BAND = new Error('no_visible_band');
  const checkTarget = () => {
    if (!sc.isConnected || !matchesTarget() || document.hidden) throw TARGET_CHANGED;
  };

  // DOM change counters (childList / characterData under the scroller).
  const mut = {
    turnAdded: 0,
    turnRemoved: 0,
    records: 0,
    addedElements: 0,
    removedElements: 0,
    removedSubtreeElements: 0,
  };
  const inColumn = (parent: Node) => {
    for (let node: Node | null = parent; node instanceof Element; node = node.parentElement) {
      if (node === column?.el) return true;
      if (getComputedStyle(node).display !== 'contents') return false;
    }
    return false;
  };
  const touchesTurn = (n: Node, parent: Node) => {
    if (!(n instanceof Element) || blockSource === 'none') return false;
    if (blockSource === 'structural') return n.tagName === column?.tag && inColumn(parent);
    return n.matches(markerSelector) || n.querySelector(markerSelector) !== null;
  };
  // Size changes of turns after they were first seen (late images, code highlighting, math, diagrams).
  const heights = new WeakMap<Element, number>();
  const observed = new Set<Element>();
  const resize = { afterMount: 0, aboveBand: 0, maxDeltaPx: 0 };
  const ro = new ResizeObserver((entries) => {
    for (const e of entries) {
      if (!e.target.isConnected) continue; // removal by list recycling is not a size change
      const h = e.target.getBoundingClientRect().height;
      const prev = heights.get(e.target);
      heights.set(e.target, h);
      if (prev === undefined || Math.abs(h - prev) <= 1) continue;
      resize.afterMount += 1;
      resize.maxDeltaPx = Math.max(resize.maxDeltaPx, Math.round(Math.abs(h - prev)));
      if (e.target.getBoundingClientRect().bottom < bandTop) resize.aboveBand += 1;
    }
  });
  const observeTurns = () => {
    const mounted = new Set(turns());
    for (const turn of observed) {
      if (!mounted.has(turn)) {
        ro.unobserve(turn);
        observed.delete(turn);
      }
    }
    for (const turn of mounted) {
      if (observed.has(turn)) continue;
      heights.set(turn, turn.getBoundingClientRect().height);
      ro.observe(turn);
      observed.add(turn);
    }
  };
  const mo = new MutationObserver((list) => {
    observeTurns();
    for (const m of list) {
      mut.records += 1;
      m.addedNodes.forEach((n) => {
        if (n instanceof Element) mut.addedElements += 1;
        if (touchesTurn(n, m.target)) mut.turnAdded += 1;
      });
      m.removedNodes.forEach((n) => {
        if (n instanceof Element) {
          mut.removedElements += 1;
          mut.removedSubtreeElements += 1 + n.getElementsByTagName('*').length;
        }
        if (touchesTurn(n, m.target)) mut.turnRemoved += 1;
      });
    }
  });

  const settle = async () => {
    const t = performance.now();
    let stable = 0;
    let last = '';
    while (performance.now() - t < 3000 && stable < 3) {
      await sleep(24);
      const a = turns()[0];
      const sig = `${sc.scrollHeight}:${Math.round(sc.scrollTop)}:${a ? Math.round(a.getBoundingClientRect().top) : ''}:${turns().length}`;
      stable = sig === last ? stable + 1 : 0;
      last = sig;
    }
    return Math.round(performance.now() - t);
  };

  const base = {
    ...report,
    scroller: scrollerReport,
    turnDetection,
    floating,
    band,
    contentAtStart,
  };
  let measurements = {};
  let status = 'completed';
  let stage = 'visible_band';
  let failure: {
    stage: string;
    reason: string;
    scrollStarted: boolean;
    errorType?: string;
  } | null = null;
  let restoration: Restoration = {
    method: 'unavailable',
    errorPx: null,
    restored: false,
  };
  const incompleteReasons: string[] = [];
  state.scanWebScrollProbeRunning = true;
  try {
    checkTarget();
    if (bandFailure) throw NO_BAND;
    stage = 'top_load';
    mo.observe(sc, { childList: true, subtree: true, characterData: true });

    // 5. Top: does older content load when the top is reached?
    const top0 = { scrollHeight: sc.scrollHeight, turns: turns().length };
    const elementsAtStart = sc.getElementsByTagName('*').length;
    const keysNow = () => new Set(turns().map(turnKey).filter(Boolean));
    observeTurns();
    move(0);
    await settle();
    const topKeys = keysNow();
    let rounds = 0;
    let heightOnlyRounds = 0;
    let quietMs = 0;
    let prevCount = turns().length;
    let prevHeight = sc.scrollHeight;
    let prevTopMutationCount = mut.records;
    while (quietMs < quietWindowMs && performance.now() - started < limitMs / 3) {
      await sleep(500);
      checkTarget();
      if (sc.scrollTop > 0) move(0);
      observeTurns();
      const currentKeys = keysNow();
      const changed = sc.scrollHeight !== prevHeight || mut.records !== prevTopMutationCount;
      const hasNewKey = [...currentKeys].some((key) => !topKeys.has(key));
      if (changed || hasNewKey || turns().length !== prevCount) {
        // New turns appearing at the top = older messages loaded; height change alone = late rendering.
        let added = 0;
        currentKeys.forEach((k) => {
          if (!topKeys.has(k)) {
            added += 1;
            topKeys.add(k);
          }
        });
        if (added > 0 || turns().length > prevCount) rounds += 1;
        else if (sc.scrollHeight !== prevHeight) heightOnlyRounds += 1;
        prevCount = turns().length;
        quietMs = 0;
        prevHeight = sc.scrollHeight;
        prevTopMutationCount = mut.records;
      } else {
        quietMs += 500;
      }
    }
    const topLoad = {
      reachedTop: Math.abs(sc.scrollTop) <= 1,
      quietWindowReached: quietMs >= quietWindowMs,
      olderTurnRounds: rounds,
      heightOnlyRounds,
      scrollHeightBefore: top0.scrollHeight,
      scrollHeightAfter: sc.scrollHeight,
      mountedTurnsBefore: top0.turns,
      mountedTurnsAfter: turns().length,
    };
    const elementsAfterTop = sc.getElementsByTagName('*').length;

    // 6. Walk down and measure position accuracy and DOM changes at each step.
    stage = 'walk';
    const seenKeys = new Set();
    const elementOfKey = new Map<string, WeakRef<Element>>();
    let remounted = 0;
    const distinctTurnsKey =
      blockSource === 'structural' ? 'content_offset' : blockSource === 'none' ? null : 'marker_id';
    const record = () => {
      for (const t of turns()) {
        const k = blockKey(t);
        if (!k) continue;
        seenKeys.add(k);
        const prev = elementOfKey.get(k);
        if (prev && prev.deref() !== t) remounted += 1;
        elementOfKey.set(k, new WeakRef(t));
      }
    };
    record();
    observeTurns();
    const step = Math.max(1, Math.floor((bandBottom - bandTop) * 0.8));
    let lastTop: number | null = null;
    let jumps = 0;
    let maxJump = 0;
    const w = {
      step,
      steps: 0,
      reachedBottom: false,
      mounted: [] as number[],
      settleMs: [] as number[],
      scrollTopVsRequested: [] as number[],
      anchorVsScrollTop: [] as number[],
      genericVsScrollTop: [] as number[],
      anchorLostSteps: 0,
      anchorUnavailableSteps: 0,
      genericAnchorLostSteps: 0,
      scrollHeightChangedSteps: 0,
      mutationsPerStep: [] as number[],
      imgsIncompleteAfterSettle: 0,
    };
    // Content drift: points across the band are sampled before each step; an element that keeps
    // its screen position while scrollTop changes is recorded as a still element, not as drift.
    const sampleX = view.left + viewWidth / 2;
    const sampleYs = [0.05, 0.25, 0.5, 0.75, 0.95].map((f) => bandTop + (bandBottom - bandTop) * f);
    const drift = { values: [] as number[], lostSamples: 0, stillSamples: 0 };
    const stillElements = new Map<
      Element,
      {
        tag: string;
        isScroller: boolean;
        position: string;
        top: number;
        height: number;
        width: number;
        steps: number;
      }
    >();
    const positionOf = (el: Element) => {
      if (el === sc) return 'scroller';
      for (let node: Element | null = el; node && node !== sc; node = node.parentElement) {
        const position = getComputedStyle(node).position;
        if (position !== 'static') return position;
      }
      return 'static';
    };
    for (let i = 0; i < 1500 && performance.now() - started < limitMs; i++) {
      checkTarget();
      const before = sc.scrollTop;
      if (lastTop !== null && Math.abs(before - lastTop) > 1) {
        jumps += 1;
        maxJump = Math.max(maxJump, Math.round(Math.abs(before - lastTop)));
      }
      const sh = sc.scrollHeight;
      const anchor =
        turns().find((t) => t.getBoundingClientRect().bottom > bandTop + step + 10) || null;
      const anchorTop = anchor ? anchor.getBoundingClientRect().top : 0;
      const gEl = document.elementFromPoint(box.left + box.width / 2, bandBottom - 20);
      const gTop = gEl ? gEl.getBoundingClientRect().top : 0;
      const samples = sampleYs.map((y) => {
        const el = document.elementFromPoint(sampleX, y);
        return el && sc.contains(el) ? { el, top: el.getBoundingClientRect().top } : null;
      });
      const recBefore = mut.records;
      move(before + step);
      w.settleMs.push(await settle());
      const moved = sc.scrollTop - before;
      w.steps += 1;
      w.scrollTopVsRequested.push(Math.abs(moved - Math.min(step, sh - sc.clientHeight - before)));
      if (!anchor) w.anchorUnavailableSteps += 1;
      else if (anchor.isConnected) {
        w.anchorVsScrollTop.push(Math.abs(anchorTop - anchor.getBoundingClientRect().top - moved));
      } else {
        w.anchorLostSteps += 1;
      }
      for (const sample of samples) {
        if (!sample) continue;
        if (!sample.el.isConnected) {
          drift.lostSamples += 1;
          continue;
        }
        const rect = sample.el.getBoundingClientRect();
        const shift = sample.top - rect.top;
        if (Math.abs(moved) > 1 && Math.abs(shift) < 0.5) {
          drift.stillSamples += 1;
          const entry = stillElements.get(sample.el);
          if (entry) entry.steps += 1;
          else if (stillElements.size < 10)
            stillElements.set(sample.el, {
              tag: sample.el.tagName,
              isScroller: sample.el === sc,
              position: positionOf(sample.el),
              top: Math.round(rect.top),
              height: Math.round(rect.height),
              width: Math.round(rect.width),
              steps: 1,
            });
        } else {
          drift.values.push(Math.abs(shift - moved));
        }
      }
      if (!gEl || !gEl.isConnected) w.genericAnchorLostSteps += 1;
      else w.genericVsScrollTop.push(Math.abs(gTop - gEl.getBoundingClientRect().top - moved));
      if (sc.scrollHeight !== sh) w.scrollHeightChangedSteps += 1;
      w.mutationsPerStep.push(mut.records - recBefore);
      w.mounted.push(turns().length);
      w.imgsIncompleteAfterSettle = Math.max(
        w.imgsIncompleteAfterSettle,
        Array.from(sc.querySelectorAll('img')).filter((im) => {
          const r = im.getBoundingClientRect();
          return r.bottom > bandTop && r.top < bandBottom && !im.complete;
        }).length,
      );
      record();
      observeTurns();
      lastTop = sc.scrollTop;
      await sleep(gapMs);
      checkTarget();
      if (sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 2) {
        w.reachedBottom = true;
        break;
      }
      if (moved < 0.5) break;
    }
    const walk = {
      step: w.step,
      steps: w.steps,
      reachedBottom: w.reachedBottom,
      distinctTurnsSeen: distinctTurnsKey ? seenKeys.size : null,
      distinctTurnsKey,
      mountedMin: w.steps ? Math.min(...w.mounted) : null,
      mountedMax: w.steps ? Math.max(...w.mounted) : null,
      remountedTurnElements: remounted,
      scrollHeightAtEnd: sc.scrollHeight,
      scrollHeightChangedSteps: w.scrollHeightChangedSteps,
      maxScrollTopVsRequestedPx: Math.round(Math.max(0, ...w.scrollTopVsRequested) * 10) / 10,
      maxAnchorVsScrollTopPx: w.anchorVsScrollTop.length
        ? Math.round(Math.max(...w.anchorVsScrollTop) * 10) / 10
        : null,
      maxGenericAnchorVsScrollTopPx: Math.round(Math.max(0, ...w.genericVsScrollTop) * 10) / 10,
      anchorLostSteps: w.anchorLostSteps,
      anchorUnavailableSteps: w.anchorUnavailableSteps,
      genericAnchorLostSteps: w.genericAnchorLostSteps,
      contentDrift: {
        samplesPerStep: sampleYs.length,
        movingSamples: drift.values.length,
        maxPx: drift.values.length ? Math.round(Math.max(...drift.values) * 10) / 10 : null,
        p95Px: pct(drift.values, 0.95),
        lostSamples: drift.lostSamples,
        stillSamples: drift.stillSamples,
        staticElements: [...stillElements.values()],
      },
      settleMs: {
        p50: pct(w.settleMs, 0.5),
        p95: pct(w.settleMs, 0.95),
        max: w.steps ? Math.max(...w.settleMs) : null,
      },
      mutations: {
        turnAdded: mut.turnAdded,
        turnRemoved: mut.turnRemoved,
        maxRecordsPerStep: Math.max(0, ...w.mutationsPerStep),
        addedElements: mut.addedElements,
        removedElements: mut.removedElements,
        removedSubtreeElements: mut.removedSubtreeElements,
      },
      imgsIncompleteAfterSettleMax: w.imgsIncompleteAfterSettle,
      unrequestedScrollTopJumps: { count: jumps, maxPx: maxJump },
      turnResizesAfterMount: { ...resize },
    };
    const contentAtEnd = {
      img: count('img'),
      pre: count('pre'),
      table: count('table'),
      svg: count('svg'),
      canvas: count('canvas'),
      katex: count('.katex'),
    };
    const elementsAtEnd = sc.getElementsByTagName('*').length;
    const heightChanged =
      Math.abs(topLoad.scrollHeightAfter - topLoad.scrollHeightBefore) > 1 ||
      Math.abs(walk.scrollHeightAtEnd - topLoad.scrollHeightAfter) > 1 ||
      w.scrollHeightChangedSteps > 0;
    // Heuristic classification; the counts that drive it are reported next to it.
    const heightChange = {
      kind: !heightChanged
        ? 'none'
        : mut.removedSubtreeElements >= Math.max(50, elementsAtStart * 0.02)
          ? 'dom_replacement'
          : domAtStart.contentVisibilityAuto > 0
            ? 'deferred_rendering'
            : mut.addedElements > 0
              ? 'content_added'
              : 'size_change_only',
      heuristic: true,
      elements: { atStart: elementsAtStart, afterTop: elementsAfterTop, atEnd: elementsAtEnd },
      contentVisibilityAuto: domAtStart.contentVisibilityAuto,
    };
    const hints = {
      windowIsScroller: report.window.windowScrolls,
      heightChange,
      virtualized:
        seenKeys.size === 0 ? null : mut.turnRemoved > 0 && (walk.mountedMax ?? 0) < seenKeys.size,
      olderContentLoadsAtTop: blockSource === 'none' ? null : rounds > 0,
      contentMovesIndependentlyOfScrollTop:
        walk.maxAnchorVsScrollTopPx === null ? null : walk.maxAnchorVsScrollTopPx > 1,
      lateRenderingObserved: resize.afterMount > 0 || jumps > 0 || heightOnlyRounds > 0,
      reachedBottom: w.reachedBottom,
    };
    measurements = { topLoad, walk, contentAtEnd, hints };
    if (!topLoad.reachedTop) incompleteReasons.push('top_not_reached');
    if (!topLoad.quietWindowReached) incompleteReasons.push('top_not_quiet');
    if (!walk.reachedBottom) incompleteReasons.push('bottom_not_reached');
  } catch (error) {
    status = error === TARGET_CHANGED ? 'target_changed' : 'measurement_failed';
    failure = {
      stage,
      reason:
        error === TARGET_CHANGED
          ? 'target_changed'
          : error === NO_BAND && bandFailure
            ? bandFailure
            : 'exception',
      scrollStarted,
    };
    if (failure.reason === 'exception') {
      // Only the built-in error type is kept; messages may contain page text.
      failure.errorType =
        error instanceof DOMException
          ? 'DOMException'
          : error instanceof TypeError
            ? 'TypeError'
            : error instanceof RangeError
              ? 'RangeError'
              : 'other';
    }
  } finally {
    mo.disconnect();
    ro.disconnect();
    try {
      if (!scrollStarted) {
        // The probe stopped before scrolling; report the current offset without moving the page.
        const err = Math.round((sc.scrollTop - startTop) * 10) / 10;
        restoration = { method: 'not_scrolled', errorPx: err, restored: Math.abs(err) <= 1 };
      } else if (sc.isConnected && matchesTarget()) {
        restoration = await restoreView(viewSnapshot, {
          move,
          settle,
          blocks: turns,
          keyOf: blockKey,
          keyMethod: blockSource === 'structural' ? 'content_offset' : 'anchor',
        });
      }
    } catch {
      restoration = { method: 'unavailable', errorPx: null, restored: false };
    } finally {
      delete state.scanWebScrollProbeRunning;
    }
  }
  if (!failure && !restoration.restored) incompleteReasons.push('restore_failed');
  if (status === 'completed' && incompleteReasons.length > 0) status = 'incomplete';
  return {
    ...base,
    ...measurements,
    status,
    incompleteReasons,
    failure,
    restore: restoration,
    elapsedSec: elapsedSec(),
  };
}
