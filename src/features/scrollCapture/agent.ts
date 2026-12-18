import { addCaptureShield, captureHitAt } from './captureShield';
import { takeRegion, visibleRegion } from './regionTarget';
import {
  TURN_SELECTOR,
  findConversationScroller,
  isPinned,
  isHiddenElement,
  measureVisibleBand,
} from './locate';
import { createFloatingGuard } from './floating';
import { createChangeMonitor, type Band, type MonitorMark } from './monitor';
import { createPageScrollClient, createPageScrollLog } from './pageScrollClient';
import {
  classifyMove,
  classifyPush,
  createSeek,
  isPageRebound,
  limitReason,
  nextTarget,
  recordEvent,
  seekDeadline,
  type MoveResult,
  type PushKind,
  type SeekMode,
} from './topSeek';
import { restoreView, snapshotView, type Restoration, type ViewSnapshot } from './viewRestore';

// Page side of the scroll capture. The extension page sends one command at a time; this agent
// scrolls the conversation scroller, waits for rendering in the foreground tab and reports
// geometry and change counts. It never returns page text. The session restores the floating
// elements and the scroll position on `finish`, and by itself when no command arrives for
// WATCHDOG_MS (the extension page was closed or crashed).
//
// The extension page also installs the page scroll guard in the page's main world. The session
// arms it on its scroller when the top seek starts (recording page writes of the position) and
// holds the page writes that change the view once a rebound was traced to them; the hold lasts
// through the capture and the restore, and `finish` removes the guard.

export const AGENT_VERSION = 7;
const WATCHDOG_MS = 30_000;

export type CaptureSettings = {
  quietMs: number;
  maxSettleMs: number;
  topQuietMs: number;
  /**
   * Longest time the top seek goes on without reaching a new best position. The seek also ends
   * after three times this value in total (`SEEK_POLICY.absoluteLimitFactor`).
   */
  topMaxMs: number;
};

type Session = {
  sc: HTMLElement;
  removeShield?: () => void;
  regionToken: string | undefined;
  band: Band;
  box: { top: number; left: number; height: number; width: number };
  snapshot: ViewSnapshot;
  guard: ReturnType<typeof createFloatingGuard>;
  monitor: ReturnType<typeof createChangeMonitor>;
  page: ReturnType<typeof createPageScrollClient>;
  pageLog: ReturnType<typeof createPageScrollLog>;
  mark: MonitorMark | null;
  initialHref: string;
  scrollStarted: boolean;
  abortRequested: boolean;
  lastCommandAt: number;
  watchdog: ReturnType<typeof setInterval>;
  onKey: (event: KeyboardEvent) => void;
};

let session: Session | null = null;
let lastAutoFinish: { reason: string; restoration: Restoration | null } | null = null;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const round1 = (n: number) => Math.round(n * 10) / 10;

class AgentStop extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

async function sha256Hex(text: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function move(s: Session, top: number) {
  s.scrollStarted = true;
  s.sc.scrollTo({ top, behavior: 'instant' });
}

const turnBlocks = (sc: HTMLElement) => () => Array.from(sc.querySelectorAll(TURN_SELECTOR));
const turnKey = (el: Element) =>
  el.getAttribute('data-turn-id') ||
  el.getAttribute('data-message-id') ||
  el.getAttribute('data-testid') ||
  '';

const maxTopOf = (sc: HTMLElement) => Math.max(0, sc.scrollHeight - sc.clientHeight);

function checkTarget(s: Session) {
  if (s.abortRequested) throw new AgentStop('aborted_by_user');
  if (!s.sc.isConnected || location.href !== s.initialHref) throw new AgentStop('target_changed');
  if (document.hidden) throw new AgentStop('target_hidden');
}

/** Rows next to the band edges still show the scroller, and the scroller has not moved. */
function bandIntact(s: Session) {
  const box = s.sc.getBoundingClientRect();
  if (
    Math.abs(box.top - s.box.top) > 0.5 ||
    Math.abs(box.left - s.box.left) > 0.5 ||
    Math.abs(box.height - s.box.height) > 0.5 ||
    Math.abs(box.width - s.box.width) > 0.5
  ) {
    return false;
  }
  const width = s.band.right - s.band.left;
  for (const fx of [0.25, 0.5, 0.75]) {
    for (const y of [s.band.top + 1.5, (s.band.top + s.band.bottom) / 2, s.band.bottom - 1.5]) {
      const hit = captureHitAt(s.band.left + width * fx, y);
      if (!hit || !s.sc.contains(hit)) return false;
    }
  }
  return true;
}

const REPLACED = new Set(['IMG', 'SVG', 'CANVAS', 'VIDEO', 'IFRAME', 'PICTURE', 'MATH']);

/**
 * Counts content elements of the scroller that lie in the strip between the band and the edge
 * of the scroller (under a pinned bar or a covering element). At the top and bottom scroll
 * positions that strip can never enter the band. Only the presence of text is tested.
 */
function hiddenContent(s: Session, which: 'top' | 'bottom') {
  const box = s.sc.getBoundingClientRect();
  const viewTop = Math.max(0, box.top);
  const viewBottom = Math.min(innerHeight, box.bottom);
  const [from, to] = which === 'top' ? [viewTop, s.band.top] : [s.band.bottom, viewBottom];
  if (to - from < 1) return 0;
  const found = new Set<Element>();
  const width = s.band.right - s.band.left;
  const isContent = (el: Element) => {
    if (REPLACED.has(el.tagName.toUpperCase())) return true;
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim() !== '') return true;
    }
    return false;
  };
  const pinnedOrHidden = (el: Element) => {
    for (let node: Element | null = el; node && node !== s.sc; node = node.parentElement) {
      if (isPinned(node) || isHiddenElement(node)) return true;
    }
    return false;
  };
  for (let y = from + 1; y < to; y += 3) {
    for (let i = 0; i < 7; i++) {
      for (const el of document.elementsFromPoint(s.band.left + (width * (i + 0.5)) / 7, y)) {
        if (el === s.sc || !s.sc.contains(el) || found.has(el) || !isContent(el)) continue;
        const r = el.getBoundingClientRect();
        const hidden = which === 'top' ? r.top < s.band.top - 0.5 : r.bottom > s.band.bottom + 0.5;
        if (hidden && !pinnedOrHidden(el)) found.add(el);
      }
    }
  }
  return found.size;
}

async function settleForRestore(sc: HTMLElement) {
  const started = performance.now();
  let stable = 0;
  let last = '';
  while (performance.now() - started < 3000 && stable < 3) {
    await sleep(24);
    const signature = `${sc.scrollHeight}:${Math.round(sc.scrollTop)}`;
    stable = signature === last ? stable + 1 : 0;
    last = signature;
  }
}

async function finish(reason: string | null) {
  const s = session;
  if (!s) return { restoration: null, floatingRestored: 0, pageScroll: null };
  session = null;
  clearInterval(s.watchdog);
  removeEventListener('keydown', s.onKey, true);
  s.monitor.stop();
  s.removeShield?.();
  const floatingRestored = s.guard.restore();
  let restoration: Restoration = { method: 'not_scrolled', errorPx: 0, restored: true };
  try {
    if (s.scrollStarted && s.sc.isConnected) {
      restoration = await restoreView(s.snapshot, {
        move: (top) => s.sc.scrollTo({ top, behavior: 'instant' }),
        settle: () => settleForRestore(s.sc),
        blocks: turnBlocks(s.sc),
        keyOf: turnKey,
      });
    } else if (s.scrollStarted) {
      restoration = {
        method: 'scroller_removed',
        errorPx: null,
        restored: false,
        failureReason:
          !s.regionToken && findConversationScroller().scroller
            ? 'scroller_replaced'
            : 'scroller_removed',
        original: s.snapshot.original,
        blocksAtSnapshot: s.snapshot.blocksAtSnapshot,
      };
    }
  } finally {
    s.pageLog.add(s.page.disarm());
  }
  if (reason) lastAutoFinish = { reason, restoration };
  return { restoration, floatingRestored, pageScroll: s.pageLog.summary() };
}

let interruptedRestore: Promise<void> | undefined;

/** Only the preview that owns this selection may release its shield and scroll lock. */
export function disconnectRegion(token: string): void {
  if (session?.regionToken !== token) return;
  session.abortRequested = true;
  interruptedRestore = finish('preview_closed')
    .then(() => undefined)
    .catch(() => undefined)
    .finally(() => {
      interruptedRestore = undefined;
    });
}

async function prepare(arg: { fingerprint?: string; regionToken?: string }) {
  if (interruptedRestore) await interruptedRestore;
  if (
    !arg.regionToken &&
    (location.origin !== 'https://chatgpt.com' || !/^\/c\/[^/]+/.test(location.pathname))
  ) {
    return { ok: false as const, reason: 'unsupported_page' };
  }
  if (!arg.regionToken && arg.fingerprint && (await sha256Hex(location.href)) !== arg.fingerprint) {
    return { ok: false as const, reason: 'target_changed' };
  }
  if (session) return { ok: false as const, reason: 'already_running' };
  const detected = arg.regionToken ? null : findConversationScroller();
  const sc = arg.regionToken ? takeRegion(arg.regionToken) : detected?.scroller;
  if (!sc)
    return {
      ok: false as const,
      reason: arg.regionToken ? 'selected_region_unavailable' : 'no_conversation_scroller',
    };
  const selectedView = arg.regionToken ? visibleRegion(sc) : null;
  const measured = measureVisibleBand(sc, selectedView?.view);
  if (measured.failure) {
    return { ok: false as const, reason: measured.failure, band: measured.band };
  }
  const box = measured.box;
  // The band excludes the scroller's border and scrollbar.
  const contentLeft = box.left + sc.clientLeft;
  const band: Band = {
    top: measured.top,
    bottom: measured.bottom,
    left: Math.max(0, contentLeft, measured.view.left),
    right: Math.min(innerWidth, contentLeft + sc.clientWidth, measured.view.right),
  };
  if (band.right - band.left < 40) return { ok: false as const, reason: 'band_too_narrow' };
  const snapshot = snapshotView({
    scroller: sc,
    view: band,
    refTop: band.top,
    refBottom: band.bottom,
    blocks: turnBlocks(sc),
    keyOf: turnKey,
  });
  const roles: Record<string, number> = {};
  for (const f of measured.floating) roles[f.role] = (roles[f.role] ?? 0) + 1;
  const s: Session = {
    sc,
    regionToken: arg.regionToken,
    ...(arg.regionToken ? { removeShield: addCaptureShield() } : {}),
    band,
    box: { top: box.top, left: box.left, height: box.height, width: box.width },
    snapshot,
    guard: createFloatingGuard(sc, {
      ...band,
      viewTop: measured.view.top,
      viewBottom: measured.view.bottom,
    }),
    monitor: createChangeMonitor(sc, band),
    page: createPageScrollClient(sc),
    pageLog: createPageScrollLog(),
    mark: null,
    initialHref: location.href,
    scrollStarted: false,
    abortRequested: false,
    lastCommandAt: performance.now(),
    watchdog: 0 as unknown as ReturnType<typeof setInterval>,
    onKey: (event) => {
      if (event.key === 'Escape') s.abortRequested = true;
    },
  };
  s.watchdog = setInterval(() => {
    if (performance.now() - s.lastCommandAt > WATCHDOG_MS) void finish('watchdog');
  }, 1000);
  addEventListener('keydown', s.onKey, true);
  session = s;
  lastAutoFinish = null;
  return {
    ok: true as const,
    agentVersion: AGENT_VERSION,
    devicePixelRatio,
    viewport: { width: innerWidth, height: innerHeight },
    band: {
      top: round1(band.top),
      bottom: round1(band.bottom),
      left: round1(band.left),
      right: round1(band.right),
      limitedBy: measured.band.limitedBy,
    },
    // Rows of the scroller viewport above the band (content y of the band top at scrollTop 0).
    bandOffset: round1(band.top - (box.top + sc.clientTop)),
    scroll: {
      top: round1(sc.scrollTop),
      height: sc.scrollHeight,
      client: sc.clientHeight,
      maxTop: maxTopOf(sc),
    },
    scrollerSelection: detected?.report.selection ?? 'selected_region',
    ...(selectedView ? { regionClipped: selectedView.clipped } : {}),
    floatingRoles: roles,
  };
}

function visibleAnchor(s: Session) {
  const hit = captureHitAt((s.band.left + s.band.right) / 2, (s.band.top + s.band.bottom) / 2);
  if (!hit || hit === s.sc || !s.sc.contains(hit)) return null;
  return hit.closest(TURN_SELECTOR) ?? hit;
}

/** Scroll position and the element in the middle of the band, to tell later pushes apart. */
type ViewPoint = { top: number; anchor: Element | null; anchorTop: number | null };

function viewPoint(s: Session): ViewPoint {
  const anchor = visibleAnchor(s);
  return {
    top: s.sc.scrollTop,
    anchor,
    anchorTop: anchor ? anchor.getBoundingClientRect().top : null,
  };
}

/** The element seen in the middle of the band is still there, at the same place. */
function viewKeptSince(s: Session, seen: ViewPoint) {
  if (!seen.anchor || seen.anchorTop === null || !seen.anchor.isConnected) return false;
  if (!s.sc.contains(seen.anchor) || visibleAnchor(s) !== seen.anchor) return false;
  return Math.abs(seen.anchor.getBoundingClientRect().top - seen.anchorTop) <= VIEW_KEPT_PX;
}

const VIEW_KEPT_PX = 2;
const OBSERVE_MIN_MS = 100;
const OBSERVE_QUIET_MS = 100;
const OBSERVE_MAX_MS = 1500;
const MAX_SAMPLES = 12;
const MAX_PUSH_RECORDS = 20;

/**
 * Watches the scroller after a move (or while it rests). The watch lasts at least
 * OBSERVE_MIN_MS and goes on until the position, the scroll height and the middle element of
 * the band have been still for OBSERVE_QUIET_MS. After a push by the page, or when
 * `untilDomQuiet` is set, DOM and size changes also keep the watch going, so the next move starts
 * on a page that finished its own update. OBSERVE_MAX_MS bounds one watch.
 */
async function observeTopMotion(
  s: Session,
  deadline: number,
  mark: MonitorMark,
  untilDomQuiet = false,
) {
  const started = performance.now();
  const anchor = visibleAnchor(s);
  const scrollTop = s.sc.scrollTop;
  const anchorTop = anchor?.getBoundingClientRect().top;
  const initialTotals = s.monitor.totals();
  const read = () => {
    const changes = s.monitor.since(mark);
    const totals = s.monitor.totals();
    const anchorInScroller = anchor !== null && anchor.isConnected && s.sc.contains(anchor);
    return {
      ms: Math.round(performance.now() - started),
      scrollTop: round1(s.sc.scrollTop),
      scrollHeight: s.sc.scrollHeight,
      scrollerConnected: s.sc.isConnected,
      anchorInScroller: anchor === null ? null : anchorInScroller,
      sameVisibleAnchor: anchor === null ? null : anchor === visibleAnchor(s),
      anchorDeltaPx:
        anchorInScroller && anchorTop !== undefined
          ? round1(anchor.getBoundingClientRect().top - anchorTop)
          : null,
      mutations: totals.mutations - initialTotals.mutations,
      resizes: totals.resizes - initialTotals.resizes,
      bandChanges: changes.band,
      visibleContentChanged: changes.visibleContentChanged,
    };
  };
  let previous = read();
  const samples = [previous];
  let heightChanges = 0;
  let movedBack = false;
  let quietSince = started;
  const endAt = Math.min(deadline, started + OBSERVE_MAX_MS);
  while (performance.now() < endAt && previous.scrollerConnected) {
    const remaining =
      Math.min(endAt, Math.max(started + OBSERVE_MIN_MS, quietSince + OBSERVE_QUIET_MS)) -
      performance.now();
    if (remaining <= 0) break;
    await sleep(Math.min(24, remaining));
    if (s.sc.isConnected) checkTarget(s);
    const sample = read();
    if (sample.scrollHeight !== previous.scrollHeight) heightChanges++;
    movedBack ||= sample.scrollTop > scrollTop + 0.5;
    const moved =
      sample.scrollTop !== previous.scrollTop ||
      sample.scrollHeight !== previous.scrollHeight ||
      sample.anchorDeltaPx !== previous.anchorDeltaPx ||
      sample.sameVisibleAnchor !== previous.sameVisibleAnchor;
    const busy = sample.mutations !== previous.mutations || sample.resizes !== previous.resizes;
    if (moved || ((movedBack || untilDomQuiet) && busy)) quietSince = performance.now();
    // The first samples and every later change of the position are kept.
    if (
      samples.length < MAX_SAMPLES &&
      (samples.length < MAX_SAMPLES / 2 || sample.scrollTop !== previous.scrollTop)
    ) {
      samples.push(sample);
    }
    previous = sample;
  }
  const viewKept =
    previous.sameVisibleAnchor === true &&
    previous.anchorDeltaPx !== null &&
    Math.abs(previous.anchorDeltaPx) <= VIEW_KEPT_PX;
  return { samples, last: previous, heightChanges, movedBack, viewKept };
}

async function start(s: Session, settings: CaptureSettings) {
  checkTarget(s);
  s.guard.scan();
  s.monitor.start();
  s.pageLog.add(s.page.arm('observe'));
  const started = performance.now();
  let seek = createSeek(s.sc.clientHeight, s.sc.scrollTop, started);
  /** Page writes of the position since the previous call (also renews the guard's lease). */
  const takePageWrites = () => {
    const reply = s.page.take();
    s.pageLog.add(reply);
    return reply?.writes ?? [];
  };
  /** Holds page writes that change the view; the seek may then jump once more. */
  const holdPageWrites = (attempt: number) => {
    if (seek.pageGuardAt !== null) return;
    const reply = s.page.setMode('block');
    s.pageLog.add(reply);
    if (reply?.mode !== 'block') return;
    s.pageLog.engaged(attempt);
    seek = recordEvent(seek, { kind: 'guarded', attempt, now: performance.now() });
  };
  let delayedRebound: Awaited<ReturnType<typeof observeTopMotion>> | null = null;
  const overflowAnchor = getComputedStyle(s.sc).overflowAnchor;
  const attempts: Array<{
    mode: SeekMode;
    stepPx: number;
    requestedTop: number;
    before: { scrollTop: number; scrollHeight: number };
    immediate: { scrollTop: number; scrollHeight: number };
    after: { scrollTop: number; scrollHeight: number };
    maxTopAfter: number;
    visibleContentChangedImmediately: boolean;
    visibleContentChangedAfterWait: boolean;
    observation: Awaited<ReturnType<typeof observeTopMotion>>;
    result: MoveResult;
    /** Page writes of the position during the watch, and how many of them were held. */
    pageWrites: number;
    pageWritesBlocked: number;
  }> = [];
  // Pushes by the page while no move was being watched (between moves or at the top).
  const pushes: Array<{
    attempt: number;
    at: 'between_moves' | 'at_top';
    fromTop: number;
    toTop: number;
    toMaxTop: boolean;
    push: PushKind;
  }> = [];
  const pushCounts: Record<PushKind, number> = { rebounded: 0, extended_above: 0, adjusted: 0 };
  // Distance covered by the last move command; the first move starts from the current position.
  let lastMovePx = s.sc.scrollTop;
  const recordPush = (at: 'between_moves' | 'at_top', fromTop: number, viewKept: boolean) => {
    const toTop = s.sc.scrollTop;
    const push = classifyPush({ shiftPx: toTop - fromTop, lastMovePx, viewKept });
    seek = recordEvent(seek, {
      kind: 'pushed',
      push,
      attempt: attempts.length,
      shiftPx: toTop - fromTop,
      after: toTop,
      now: performance.now(),
    });
    pushCounts[push]++;
    if (pushes.length < MAX_PUSH_RECORDS) {
      pushes.push({
        attempt: attempts.length,
        at,
        fromTop: round1(fromTop),
        toTop: round1(toTop),
        toMaxTop: Math.abs(toTop - maxTopOf(s.sc)) <= 1,
        push,
      });
    }
    return push;
  };
  const position = () => ({ scrollTop: round1(s.sc.scrollTop), scrollHeight: s.sc.scrollHeight });
  let previousHeight = s.sc.scrollHeight;
  let heightChanges = 0;
  let settled = false;
  let reachedTopOnce = s.sc.scrollTop <= 0.5;
  let stableSince: number | null = null;
  let heldMs: number | null = null;
  let pollsAtTop = 0;
  let limitedBy: ReturnType<typeof limitReason> = null;
  let last = s.monitor.mark();
  let seen = viewPoint(s);
  while (s.sc.isConnected) {
    const now = performance.now();
    limitedBy = limitReason(seek, now, settings.topMaxMs);
    if (limitedBy) break;
    // The seek can outlast WATCHDOG_MS while it still makes progress.
    s.lastCommandAt = now;
    const deadline = seekDeadline(seek, settings.topMaxMs);
    checkTarget(s);
    if (s.sc.scrollTop > seen.top + 0.5) {
      const push = recordPush('between_moves', seen.top, viewKeptSince(s, seen));
      if (isPageRebound({ kind: push, fromTop: seen.top, writes: takePageWrites() })) {
        holdPageWrites(attempts.length);
      }
      if (push === 'rebounded') {
        // The page rewrote the position: let it finish before the next, smaller move.
        stableSince = null;
        await observeTopMotion(s, deadline, last, true);
        seen = viewPoint(s);
        last = s.monitor.mark();
        continue;
      }
    }
    const before = position();
    if (before.scrollTop > 0.5) {
      stableSince = null;
      const mode = seek.mode;
      const requestedTop = nextTarget(seek, s.sc.scrollTop);
      move(s, requestedTop);
      const immediate = position();
      lastMovePx = Math.max(0, before.scrollTop - immediate.scrollTop);
      const immediateContentChanged = s.monitor.since(last).visibleContentChanged;
      if (immediate.scrollTop <= 0.5) reachedTopOnce = true;
      const observation = await observeTopMotion(s, deadline, last);
      const pageWrites = takePageWrites();
      heightChanges +=
        observation.heightChanges + Number(observation.samples[0]?.scrollHeight !== previousHeight);
      previousHeight = observation.last.scrollHeight;
      const after = position();
      const changes = s.monitor.since(last);
      const result = classifyMove({
        before: before.scrollTop,
        requested: requestedTop,
        immediate: immediate.scrollTop,
        after: after.scrollTop,
        pushedDown: observation.movedBack,
        viewKept: observation.viewKept,
      });
      seek = recordEvent(seek, {
        kind: 'move',
        result,
        attempt: attempts.length,
        stepPx: before.scrollTop - requestedTop,
        after: after.scrollTop,
        shiftPx: Math.max(0, after.scrollTop - immediate.scrollTop),
        now: performance.now(),
      });
      attempts.push({
        mode,
        stepPx: round1(before.scrollTop - requestedTop),
        requestedTop: round1(requestedTop),
        before,
        immediate,
        after,
        maxTopAfter: maxTopOf(s.sc),
        visibleContentChangedImmediately: immediateContentChanged,
        visibleContentChangedAfterWait: changes.visibleContentChanged,
        observation,
        result,
        pageWrites: pageWrites.length,
        pageWritesBlocked: pageWrites.filter((w) => w.blocked).length,
      });
      if (isPageRebound({ kind: result, fromTop: immediate.scrollTop, writes: pageWrites })) {
        holdPageWrites(attempts.length - 1);
      }
    } else {
      reachedTopOnce = true;
      s.guard.scan();
      s.monitor.observeBand();
      const observation = await observeTopMotion(s, deadline, last);
      const pageWrites = takePageWrites();
      heightChanges +=
        observation.heightChanges + Number(observation.samples[0]?.scrollHeight !== previousHeight);
      previousHeight = observation.last.scrollHeight;
      if (observation.movedBack) {
        delayedRebound = observation;
        const push = recordPush('at_top', 0, observation.viewKept);
        if (isPageRebound({ kind: push, fromTop: 0, writes: pageWrites })) {
          holdPageWrites(attempts.length);
        }
      }
      if (!s.sc.isConnected) break;
      const changes = s.monitor.since(last);
      const quiet =
        !observation.movedBack &&
        s.sc.scrollTop <= 0.5 &&
        bandIntact(s) &&
        changes.band === 0 &&
        !changes.visibleContentChanged &&
        !s.monitor.pixelsPending();
      pollsAtTop++;
      if (!quiet) stableSince = null;
      else stableSince ??= performance.now();
      if (stableSince !== null && performance.now() - stableSince >= settings.topQuietMs) {
        settled = true;
        heldMs = Math.round(performance.now() - stableSince);
      }
    }
    // A virtual list can revise the offscreen height without disturbing the visible band.
    if (s.sc.scrollHeight !== previousHeight) {
      heightChanges++;
      previousHeight = s.sc.scrollHeight;
    }
    seen = viewPoint(s);
    last = s.monitor.mark();
    if (settled) break;
  }
  const scrollerStatus = s.sc.isConnected
    ? 'connected'
    : !s.regionToken && findConversationScroller().scroller
      ? 'replaced'
      : 'removed';
  const reachedTop = scrollerStatus === 'connected' && s.sc.scrollTop <= 0.5;
  const rebounds = seek.jumpRebounds + seek.climbRebounds;
  const unmovedAttempts = attempts.filter((sample) => sample.result === 'no_movement').length;
  const reason =
    scrollerStatus !== 'connected'
      ? `top_scroller_${scrollerStatus}`
      : settled && reachedTop
        ? null
        : !reachedTop && (rebounds > 0 || delayedRebound !== null)
          ? 'top_scroll_rebounded'
          : !reachedTop && attempts.length > 0 && unmovedAttempts === attempts.length
            ? 'top_scroll_no_movement'
            : !reachedTop
              ? 'top_seek_timeout'
              : 'top_visible_content_unstable';

  return {
    ok: true as const,
    reachedTop,
    reachedTopOnce,
    reason,
    attempts,
    strategy: {
      finalMode: seek.mode,
      switchedToClimbAt: seek.switchedToClimbAt,
      pageGuardAt: seek.pageGuardAt,
      jumpRebounds: seek.jumpRebounds,
      climbRebounds: seek.climbRebounds,
      extendedAbove: seek.extendedAbove,
      finalStepPx: round1(seek.stepPx),
      ceilingPx: round1(seek.ceilingPx),
      pushes: pushCounts,
      pushSamples: pushes,
      limitedBy,
      lastProgressMs: Math.round(seek.lastProgressAt - started),
    },
    scrollerStatus,
    overflowAnchor,
    delayedRebound,
    pollsAtTop,
    heldMs,
    finalScrollTop: position().scrollTop,
    settled,
    heightChanges,
    waitedMs: Math.round(performance.now() - started),
    scrollHeight: s.sc.scrollHeight,
    maxTop: maxTopOf(s.sc),
    hiddenAtTop: reachedTop ? hiddenContent(s, 'top') : 0,
    floating: s.guard.stats(),
    pageScroll: s.pageLog.summary(),
  };
}

async function step(
  s: Session,
  arg: { top: number; minDelayMs: number } & Pick<CaptureSettings, 'quietMs' | 'maxSettleMs'>,
) {
  checkTarget(s);
  const started = performance.now();
  const changesBefore = s.mark ? s.monitor.since(s.mark) : null;
  const watchStep = Boolean(s.regionToken && s.mark);
  if (watchStep) s.pageLog.add(s.page.take());
  if (Math.abs(s.sc.scrollTop - arg.top) > 0.5) move(s, arg.top);
  const immediate = s.sc.scrollTop;
  s.guard.scan();
  const quiet = await s.monitor.waitQuiet({ quietMs: arg.quietMs, maxMs: arg.maxSettleMs });
  s.guard.scan();
  const remaining = arg.minDelayMs - (performance.now() - started);
  if (remaining > 0) await sleep(remaining);
  checkTarget(s);
  const writes = s.page.take();
  s.pageLog.add(writes);
  const actual = s.sc.scrollTop;
  const requested = Math.min(arg.top, maxTopOf(s.sc));
  // A stable frame can still be at the wrong position after a delayed page write.
  const displaced =
    watchStep && Math.abs(immediate - requested) < 1 && Math.abs(actual - requested) >= 1;
  const pageWrite =
    displaced &&
    writes?.mode === 'observe' &&
    writes.writes.some(
      (w) =>
        !w.blocked &&
        !w.preservesView &&
        w.toTop !== null &&
        Math.abs(w.fromTop - immediate) < 1 &&
        Math.abs(Math.min(maxTopOf(s.sc), Math.max(0, w.toTop)) - actual) < 1,
    );
  let guarded = false;
  if (pageWrite) {
    const reply = s.page.setMode('block');
    s.pageLog.add(reply);
    guarded = reply?.mode === 'block';
  }
  s.mark = s.monitor.mark();
  return {
    ok: true as const,
    ...(displaced ? { displacement: { requested, immediate, actual, guarded } } : {}),
    scrollTop: actual,
    scrollHeight: s.sc.scrollHeight,
    maxTop: maxTopOf(s.sc),
    settled: quiet.settled,
    waitedMs: Math.round(performance.now() - started),
    bandIntact: bandIntact(s),
    pointerOverContent: s.sc.matches(':hover'),
    // Changes between the previous frame and this move (none means the content stood still).
    changesSincePrevious: changesBefore && {
      all: changesBefore.all,
      heightDeltaPx: changesBefore.heightDeltaPx,
    },
  };
}

function verify(s: Session) {
  checkTarget(s);
  if (!s.mark) return { ok: false, reasons: ['no_mark'], heightDeltaPx: 0 };
  const c = s.monitor.since(s.mark);
  const reasons: string[] = [];
  if (!bandIntact(s)) reasons.push('band_not_intact');
  if (c.visibleContentChanged) reasons.push('visible_content_changed_during_capture');
  if (c.band > 0) reasons.push('band_changed_during_capture');
  if (c.scrollMovedPx > 0.5) reasons.push('scrolled_during_capture');
  if (c.probeMovedPx !== null && c.probeMovedPx > 0.5) reasons.push('content_moved_during_capture');
  if (s.abortRequested) reasons.push('aborted_by_user');
  return { ok: reasons.length === 0, reasons, heightDeltaPx: c.heightDeltaPx };
}

/** Waits for rendering at the end, so content loaded there extends the scroll range first. */
async function bottom(s: Session, arg: CaptureSettings) {
  checkTarget(s);
  const quiet = await s.monitor.waitQuiet({
    quietMs: arg.topQuietMs,
    maxMs: Math.max(arg.topQuietMs + 500, arg.maxSettleMs),
  });
  s.pageLog.add(s.page.take());
  checkTarget(s);
  return {
    ok: true as const,
    settled: quiet.settled,
    scrollTop: s.sc.scrollTop,
    scrollHeight: s.sc.scrollHeight,
    maxTop: maxTopOf(s.sc),
    changedSinceCapture: s.mark ? !verify(s).ok : true,
    hiddenAtBottom: hiddenContent(s, 'bottom'),
    floating: s.guard.stats(),
  };
}

type Failure = { ok: false; reason: string; errorType?: string };
type Result<T> = T | Failure;

/** Commands of `captureCommand`, with their argument and result types. */
export type AgentCommands = {
  prepare: {
    arg: Parameters<typeof prepare>[0];
    result: Awaited<ReturnType<typeof prepare>> | Failure;
  };
  start: { arg: CaptureSettings; result: Result<Awaited<ReturnType<typeof start>>> };
  step: { arg: Parameters<typeof step>[1]; result: Result<Awaited<ReturnType<typeof step>>> };
  verify: { arg: Record<string, never>; result: ReturnType<typeof verify> | Failure };
  bottom: {
    arg: CaptureSettings;
    result: Result<Awaited<ReturnType<typeof bottom>>>;
  };
  wait: { arg: { ms: number }; result: Result<{ ok: true }> };
  finish: {
    arg: Record<string, never>;
    result: Result<{ ok: true } & Awaited<ReturnType<typeof finish>>>;
  };
};

/** Entry point called by the extension page through `scripting.executeScript`. */
export async function captureCommand(name: string, arg: Record<string, unknown> = {}) {
  try {
    if (name === 'prepare') return await prepare(arg as Parameters<typeof prepare>[0]);
    if (name === 'lastAutoFinish') return { ok: true as const, lastAutoFinish };
    const s = session;
    if (name === 'finish') return { ok: true as const, ...(await finish(null)) };
    if (!s) return { ok: false as const, reason: lastAutoFinish ? 'session_closed' : 'no_session' };
    s.lastCommandAt = performance.now();
    try {
      if (name === 'start') return await start(s, arg as CaptureSettings);
      if (name === 'step') return await step(s, arg as Parameters<typeof step>[1]);
      if (name === 'verify') return verify(s);
      if (name === 'bottom') return await bottom(s, arg as Parameters<typeof bottom>[1]);
      if (name === 'wait') {
        await sleep(Math.min(5000, Math.max(0, Number(arg.ms) || 0)));
        return { ok: true as const };
      }
      return { ok: false as const, reason: 'unknown_command' };
    } finally {
      s.lastCommandAt = performance.now();
    }
  } catch (error) {
    if (error instanceof AgentStop) return { ok: false as const, reason: error.reason };
    return {
      ok: false as const,
      reason: 'agent_error',
      errorType: error instanceof Error ? error.name : typeof error,
    };
  }
}
