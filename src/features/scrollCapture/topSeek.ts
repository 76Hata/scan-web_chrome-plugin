// Decisions of the top seek, kept free of DOM access so they can be tested on their own.
//
// The seek starts with one direct jump to the top. A page can answer a jump by writing its own
// scroll position back (a rebound): the agent then climbs in steps for the rest of the session
// instead of repeating the jump. The step grows after clean moves up to a ceiling and shrinks,
// together with the ceiling, after each rebound; a ceiling that held for several moves is raised
// again. A push is a rebound when it changes the visible content and takes back at least
// `reboundShare` of the last move. A push that keeps the visible content in place is content
// added or re-measured above the view, and a smaller push is a correction by the page.
//
// A rebound that a page script performed (a write of the page that moved the view away from the
// top, seen by the page scroll guard) has a cause the agent can remove: once the guard holds the
// page writes that change the view, one more direct jump is allowed (`guarded`). A later rebound
// comes from the browser itself and switches to climbing as before.
//
// The seek ends when no new best position was reached for `topMaxMs`, or after
// `absoluteLimitFactor * topMaxMs` in total.

export type SeekMode = 'jump' | 'climb';

export type MoveResult =
  'reached' | 'advanced' | 'partial' | 'no_movement' | 'rebounded' | 'extended_above';

/** Scroll positions around one move command (CSS px) and how the page answered it. */
export type MoveFacts = {
  before: number;
  requested: number;
  immediate: number;
  after: number;
  /** The scroll position grew after the command took effect. */
  pushedDown: boolean;
  /** The element in the middle of the band stayed in place while the position grew. */
  viewKept: boolean;
};

export const SEEK_POLICY = {
  /** Step sizes relative to the scroller's client height. */
  initialStepRatio: 0.8,
  minStepRatio: 0.25,
  maxStepRatio: 4,
  growth: 1.5,
  growAfterCleanMoves: 2,
  shrinkOnRebound: 0.5,
  ceilingOnRebound: 0.7,
  reboundShare: 0.5,
  reprobeAfterCleanMoves: 8,
  reprobeGrowth: 1.25,
  absoluteLimitFactor: 3,
} as const;

export type PushKind = 'rebounded' | 'extended_above' | 'adjusted';

const TOP_PX = 0.5;

export type SeekState = {
  mode: SeekMode;
  stepPx: number;
  minStepPx: number;
  ceilingPx: number;
  maxStepPx: number;
  cleanMoves: number;
  cleanAtCeiling: number;
  jumpRebounds: number;
  climbRebounds: number;
  extendedAbove: number;
  switchedToClimbAt: number | null;
  /** Attempt after which page writes that change the view were held, or null. */
  pageGuardAt: number | null;
  /** Smallest position reached, shifted by content added above the view afterwards. */
  bestTop: number;
  startedAt: number;
  lastProgressAt: number;
};

export type SeekEvent =
  | {
      kind: 'move';
      result: MoveResult;
      attempt: number;
      /** Distance the move asked for (CSS px). */
      stepPx: number;
      after: number;
      /** Growth of the position while the view was kept (CSS px), for `extended_above`. */
      shiftPx: number;
      now: number;
    }
  | {
      /** The position grew while no move was in progress (between moves or at the top). */
      kind: 'pushed';
      push: PushKind;
      attempt: number;
      shiftPx: number;
      after: number;
      now: number;
    }
  | {
      /** Page writes that change the view are held from now on. */
      kind: 'guarded';
      attempt: number;
      now: number;
    };

export function classifyMove(f: MoveFacts): MoveResult {
  if (f.after <= TOP_PX) return 'reached';
  if (f.pushedDown) {
    if (f.viewKept) return 'extended_above';
    const moved = f.before - f.immediate;
    if (moved <= TOP_PX || f.after - f.immediate >= moved * SEEK_POLICY.reboundShare) {
      return 'rebounded';
    }
  }
  if (f.after < f.before - TOP_PX) return f.after <= f.requested + TOP_PX ? 'advanced' : 'partial';
  return 'no_movement';
}

/** A page write as the page scroll guard reported it. */
export type PageWriteFact = { toTop: number | null; blocked: boolean; preservesView: boolean };

/**
 * A rebound that a page script performed: at least one page write that went through moved the
 * position down from `fromTop` (or to an unknown position) and did not keep the view in place.
 */
export function isPageRebound(p: {
  kind: MoveResult | PushKind;
  fromTop: number;
  writes: readonly PageWriteFact[];
}) {
  return (
    p.kind === 'rebounded' &&
    p.writes.some(
      (w) => !w.blocked && !w.preservesView && (w.toTop === null || w.toTop > p.fromTop + TOP_PX),
    )
  );
}

/** Kind of a push that happened while no move was being watched. */
export function classifyPush(p: { shiftPx: number; lastMovePx: number; viewKept: boolean }) {
  if (p.viewKept) return 'extended_above' as const;
  return p.shiftPx >= p.lastMovePx * SEEK_POLICY.reboundShare
    ? ('rebounded' as const)
    : ('adjusted' as const);
}

export function createSeek(viewportPx: number, scrollTop: number, now: number): SeekState {
  return {
    mode: 'jump',
    stepPx: viewportPx * SEEK_POLICY.initialStepRatio,
    minStepPx: viewportPx * SEEK_POLICY.minStepRatio,
    ceilingPx: viewportPx * SEEK_POLICY.maxStepRatio,
    maxStepPx: viewportPx * SEEK_POLICY.maxStepRatio,
    cleanMoves: 0,
    cleanAtCeiling: 0,
    jumpRebounds: 0,
    climbRebounds: 0,
    extendedAbove: 0,
    switchedToClimbAt: null,
    pageGuardAt: null,
    bestTop: scrollTop,
    startedAt: now,
    lastProgressAt: now,
  };
}

export function nextTarget(s: SeekState, scrollTop: number): number {
  return s.mode === 'jump' ? 0 : Math.max(0, scrollTop - s.stepPx);
}

const toClimb = (s: SeekState, attempt: number): SeekState => ({
  ...s,
  mode: 'climb',
  switchedToClimbAt: s.switchedToClimbAt ?? attempt,
  cleanMoves: 0,
});

const rebound = (s: SeekState, attempt: number, stepPx: number): SeekState => {
  if (s.mode === 'jump') return { ...toClimb(s, attempt), jumpRebounds: s.jumpRebounds + 1 };
  return {
    ...s,
    climbRebounds: s.climbRebounds + 1,
    stepPx: Math.max(s.minStepPx, stepPx * SEEK_POLICY.shrinkOnRebound),
    ceilingPx: Math.min(s.ceilingPx, Math.max(s.minStepPx, stepPx * SEEK_POLICY.ceilingOnRebound)),
    cleanMoves: 0,
    cleanAtCeiling: 0,
  };
};

/** Records progress when `position`, in the coordinates before `shiftPx`, is a new best. */
const progressed = (s: SeekState, position: number, shiftPx: number, now: number): SeekState =>
  position - shiftPx < s.bestTop - TOP_PX
    ? { ...s, bestTop: position, lastProgressAt: now }
    : { ...s, bestTop: s.bestTop + shiftPx };

export function recordEvent(s: SeekState, e: SeekEvent): SeekState {
  if (e.kind === 'guarded') {
    if (s.pageGuardAt !== null) return s;
    return { ...s, mode: 'jump', pageGuardAt: e.attempt, cleanMoves: 0 };
  }
  if (e.kind === 'pushed') {
    if (e.push === 'rebounded') return rebound(s, e.attempt, s.stepPx);
    const shifted = { ...s, bestTop: s.bestTop + e.shiftPx };
    return e.push === 'extended_above'
      ? { ...shifted, extendedAbove: s.extendedAbove + 1 }
      : shifted;
  }
  switch (e.result) {
    case 'rebounded':
      return { ...rebound(s, e.attempt, e.stepPx), bestTop: Math.min(s.bestTop, e.after) };
    case 'extended_above':
      return {
        ...progressed(s, e.after, e.shiftPx, e.now),
        extendedAbove: s.extendedAbove + 1,
      };
    case 'reached':
      return progressed(s, 0, 0, e.now);
    case 'no_movement':
      return s.mode === 'jump' ? toClimb(s, e.attempt) : { ...s, cleanMoves: 0 };
    case 'advanced':
    case 'partial': {
      const moved = progressed(s, e.after, 0, e.now);
      if (s.mode === 'jump') return toClimb(moved, e.attempt);
      let { ceilingPx } = s;
      let cleanAtCeiling = e.stepPx >= s.ceilingPx - TOP_PX ? s.cleanAtCeiling + 1 : 0;
      if (cleanAtCeiling >= SEEK_POLICY.reprobeAfterCleanMoves) {
        ceilingPx = Math.min(s.maxStepPx, s.ceilingPx * SEEK_POLICY.reprobeGrowth);
        cleanAtCeiling = 0;
      }
      const cleanMoves = s.cleanMoves + 1;
      if (cleanMoves < SEEK_POLICY.growAfterCleanMoves) {
        return { ...moved, ceilingPx, cleanAtCeiling, cleanMoves };
      }
      return {
        ...moved,
        ceilingPx,
        cleanAtCeiling,
        cleanMoves: 0,
        stepPx: Math.min(ceilingPx, s.stepPx * SEEK_POLICY.growth),
      };
    }
  }
}

export function seekDeadline(s: SeekState, topMaxMs: number): number {
  return Math.min(
    s.lastProgressAt + topMaxMs,
    s.startedAt + topMaxMs * SEEK_POLICY.absoluteLimitFactor,
  );
}

export function limitReason(
  s: SeekState,
  now: number,
  topMaxMs: number,
): 'no_progress' | 'absolute' | null {
  if (now >= s.startedAt + topMaxMs * SEEK_POLICY.absoluteLimitFactor) return 'absolute';
  if (now >= s.lastProgressAt + topMaxMs) return 'no_progress';
  return null;
}
