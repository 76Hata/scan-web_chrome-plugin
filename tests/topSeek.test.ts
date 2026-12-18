import { describe, expect, it } from 'vitest';
import {
  classifyMove,
  classifyPush,
  createSeek,
  isPageRebound,
  limitReason,
  nextTarget,
  recordEvent,
  seekDeadline,
  SEEK_POLICY,
  type MoveFacts,
  type SeekState,
} from '@/features/scrollCapture/topSeek';

const facts = (over: Partial<MoveFacts>): MoveFacts => ({
  before: 5000,
  requested: 4500,
  immediate: 4500,
  after: 4500,
  pushedDown: false,
  viewKept: false,
  ...over,
});

describe('classifyMove', () => {
  it('reports reached when the move ends at the top', () => {
    expect(classifyMove(facts({ requested: 0, immediate: 0, after: 0 }))).toBe('reached');
    expect(classifyMove(facts({ requested: 0, immediate: 0, after: 0.4 }))).toBe('reached');
  });

  it('reports rebounded when the page pushed the scroller down and the view changed', () => {
    expect(
      classifyMove(facts({ requested: 0, immediate: 0, after: 70994.7, pushedDown: true })),
    ).toBe('rebounded');
  });

  it('reports a small push that changed the view as an adjusted move, not a rebound', () => {
    // Moved 865px up, the page corrected 17px back: most of the move stayed.
    expect(
      classifyMove(
        facts({
          before: 76960,
          requested: 76095,
          immediate: 76095,
          after: 76112,
          pushedDown: true,
        }),
      ),
    ).toBe('partial');
  });

  it('reports a push of at least half the move as a rebound', () => {
    expect(
      classifyMove(
        facts({ before: 5000, requested: 4000, immediate: 4000, after: 4500, pushedDown: true }),
      ),
    ).toBe('rebounded');
  });

  it('reports extended_above when the page pushed the scroller down but kept the view', () => {
    expect(
      classifyMove(facts({ immediate: 4500, after: 4800, pushedDown: true, viewKept: true })),
    ).toBe('extended_above');
  });

  it('separates advanced, partial and no_movement by the requested position', () => {
    expect(classifyMove(facts({}))).toBe('advanced');
    expect(classifyMove(facts({ immediate: 4700, after: 4700 }))).toBe('partial');
    expect(classifyMove(facts({ immediate: 5000, after: 5000 }))).toBe('no_movement');
  });

  it('does not report a push that ended at the top as a rebound', () => {
    expect(classifyMove(facts({ requested: 0, immediate: 0, after: 0, pushedDown: true }))).toBe(
      'reached',
    );
  });
});

describe('classifyPush', () => {
  it('separates rebounds, kept views and small adjustments', () => {
    expect(classifyPush({ shiftPx: 70994.7, lastMovePx: 75586, viewKept: false })).toBe(
      'rebounded',
    );
    expect(classifyPush({ shiftPx: 400, lastMovePx: 640, viewKept: false })).toBe('rebounded');
    expect(classifyPush({ shiftPx: 300, lastMovePx: 640, viewKept: true })).toBe('extended_above');
    expect(classifyPush({ shiftPx: 17, lastMovePx: 865, viewKept: false })).toBe('adjusted');
  });
});

describe('createSeek and nextTarget', () => {
  it('starts with one direct jump to the top', () => {
    const s = createSeek(800, 75586, 0);
    expect(s.mode).toBe('jump');
    expect(nextTarget(s, 75586)).toBe(0);
    expect(s.stepPx).toBe(800 * SEEK_POLICY.initialStepRatio);
  });

  it('climbs by the step and never below zero', () => {
    const s: SeekState = { ...createSeek(800, 5000, 0), mode: 'climb' };
    expect(nextTarget(s, 5000)).toBe(5000 - 640);
    expect(nextTarget(s, 300)).toBe(0);
  });
});

describe('recordEvent', () => {
  const jumpRebound = (s: SeekState, now = 700) =>
    recordEvent(s, {
      kind: 'move',
      result: 'rebounded',
      attempt: 0,
      stepPx: 75586,
      after: 70994.7,
      shiftPx: 0,
      now,
    });

  it('switches to climbing after a rebounded jump and does not jump again', () => {
    const s = jumpRebound(createSeek(800, 75586, 0));
    expect(s.mode).toBe('climb');
    expect(s.switchedToClimbAt).toBe(0);
    expect(s.jumpRebounds).toBe(1);
    expect(s.stepPx).toBe(640);
    expect(nextTarget(s, 70994.7)).toBe(70994.7 - 640);
  });

  it('switches to climbing when the jump stops part way or does not move', () => {
    for (const result of ['partial', 'no_movement'] as const) {
      const s = recordEvent(createSeek(800, 9000, 0), {
        kind: 'move',
        result,
        attempt: 0,
        stepPx: 9000,
        after: result === 'partial' ? 4000 : 9000,
        shiftPx: 0,
        now: 100,
      });
      expect(s.mode).toBe('climb');
    }
  });

  it('keeps jumping when the page only extended the content above the view', () => {
    const s = recordEvent(createSeek(800, 9000, 0), {
      kind: 'move',
      result: 'extended_above',
      attempt: 0,
      stepPx: 9000,
      after: 1200,
      shiftPx: 1200,
      now: 100,
    });
    expect(s.mode).toBe('jump');
    expect(s.extendedAbove).toBe(1);
    expect(s.lastProgressAt).toBe(100);
  });

  it('grows the step after clean moves up to the ceiling', () => {
    let s = jumpRebound(createSeek(800, 75586, 0));
    let top = 70994.7;
    const steps: number[] = [];
    for (let i = 1; i <= 12; i++) {
      const target = nextTarget(s, top);
      steps.push(top - target);
      s = recordEvent(s, {
        kind: 'move',
        result: 'advanced',
        attempt: i,
        stepPx: top - target,
        after: target,
        shiftPx: 0,
        now: 700 + i * 200,
      });
      top = target;
    }
    expect(steps[0]).toBe(640);
    expect(steps[1]).toBe(640);
    expect(steps[2]).toBe(960);
    expect(Math.max(...steps)).toBe(800 * SEEK_POLICY.maxStepRatio);
    expect(s.cleanMoves).toBeLessThan(SEEK_POLICY.growAfterCleanMoves);
  });

  it('halves the step and lowers the ceiling after a rebounded climb', () => {
    let s = jumpRebound(createSeek(800, 75586, 0));
    s = { ...s, stepPx: 2000 };
    s = recordEvent(s, {
      kind: 'move',
      result: 'rebounded',
      attempt: 5,
      stepPx: 2000,
      after: 60000,
      shiftPx: 0,
      now: 2000,
    });
    expect(s.climbRebounds).toBe(1);
    expect(s.stepPx).toBe(1000);
    expect(s.ceilingPx).toBe(1400);
    expect(s.cleanMoves).toBe(0);
  });

  it('raises a lowered ceiling again after clean moves at the ceiling', () => {
    let s = jumpRebound(createSeek(800, 75586, 0));
    s = recordEvent(s, {
      kind: 'move',
      result: 'rebounded',
      attempt: 1,
      stepPx: 1000,
      after: 70000,
      shiftPx: 0,
      now: 1000,
    });
    expect(s.ceilingPx).toBe(700);
    let top = 70000;
    for (let i = 2; i < 2 + SEEK_POLICY.reprobeAfterCleanMoves + 2; i++) {
      const target = nextTarget(s, top);
      s = recordEvent(s, {
        kind: 'move',
        result: 'advanced',
        attempt: i,
        stepPx: top - target,
        after: target,
        shiftPx: 0,
        now: 1000 + i * 100,
      });
      top = target;
    }
    expect(s.ceilingPx).toBe(700 * SEEK_POLICY.reprobeGrowth);
    expect(s.ceilingPx).toBeLessThanOrEqual(800 * SEEK_POLICY.maxStepRatio);
  });

  it('never shrinks the step below the minimum', () => {
    let s = jumpRebound(createSeek(800, 75586, 0));
    for (let i = 0; i < 10; i++) {
      s = recordEvent(s, {
        kind: 'move',
        result: 'rebounded',
        attempt: i + 1,
        stepPx: s.stepPx,
        after: 70000,
        shiftPx: 0,
        now: 1000 + i,
      });
    }
    expect(s.stepPx).toBe(800 * SEEK_POLICY.minStepRatio);
    expect(s.ceilingPx).toBe(800 * SEEK_POLICY.minStepRatio);
  });

  it('treats a push between moves that changed the view as a rebound of the last step', () => {
    let s = jumpRebound(createSeek(800, 75586, 0));
    s = recordEvent(s, {
      kind: 'pushed',
      push: 'rebounded',
      attempt: 3,
      shiftPx: 900,
      after: 70000,
      now: 1500,
    });
    expect(s.climbRebounds).toBe(1);
    expect(s.stepPx).toBe(320);
  });

  it('keeps the step after a small adjustment between moves', () => {
    let s = jumpRebound(createSeek(800, 75586, 0));
    s = recordEvent(s, {
      kind: 'pushed',
      push: 'adjusted',
      attempt: 3,
      shiftPx: 17,
      after: 71011.7,
      now: 1500,
    });
    expect(s.climbRebounds).toBe(0);
    expect(s.stepPx).toBe(640);
    expect(s.bestTop).toBe(71011.7);
  });

  it('switches to climbing when the view is pushed away after the jump reached the top', () => {
    let s = createSeek(800, 75586, 0);
    s = recordEvent(s, {
      kind: 'move',
      result: 'reached',
      attempt: 0,
      stepPx: 75586,
      after: 0,
      shiftPx: 0,
      now: 100,
    });
    expect(s.mode).toBe('jump');
    s = recordEvent(s, {
      kind: 'pushed',
      push: 'rebounded',
      attempt: 1,
      shiftPx: 70994.7,
      after: 70994.7,
      now: 780,
    });
    expect(s.mode).toBe('climb');
    expect(s.jumpRebounds).toBe(1);
    expect(s.switchedToClimbAt).toBe(1);
  });

  it('shifts the best position when content is added above the kept view', () => {
    let s = jumpRebound(createSeek(800, 75586, 0));
    s = recordEvent(s, {
      kind: 'move',
      result: 'advanced',
      attempt: 1,
      stepPx: 640,
      after: 70354.7,
      shiftPx: 0,
      now: 1000,
    });
    expect(s.bestTop).toBe(70354.7);
    s = recordEvent(s, {
      kind: 'pushed',
      push: 'extended_above',
      attempt: 2,
      shiftPx: 300,
      after: 70654.7,
      now: 1100,
    });
    expect(s.bestTop).toBe(70654.7);
    expect(s.lastProgressAt).toBe(1000);
    expect(s.extendedAbove).toBe(1);
    expect(s.climbRebounds).toBe(0);
  });
});

describe('progress and limits', () => {
  it('counts only new best positions as progress', () => {
    let s = createSeek(800, 5000, 0);
    s = recordEvent(s, {
      kind: 'move',
      result: 'rebounded',
      attempt: 0,
      stepPx: 5000,
      after: 5000,
      shiftPx: 0,
      now: 900,
    });
    expect(s.lastProgressAt).toBe(0);
    s = recordEvent(s, {
      kind: 'move',
      result: 'advanced',
      attempt: 1,
      stepPx: 640,
      after: 4360,
      shiftPx: 0,
      now: 1200,
    });
    expect(s.lastProgressAt).toBe(1200);
  });

  it('stops after topMaxMs without progress or after the absolute limit', () => {
    const s = createSeek(800, 5000, 1000);
    expect(seekDeadline(s, 20000)).toBe(21000);
    expect(limitReason(s, 20999, 20000)).toBeNull();
    expect(limitReason(s, 21000, 20000)).toBe('no_progress');
    const moving = { ...s, lastProgressAt: 59000 };
    expect(seekDeadline(moving, 20000)).toBe(1000 + 20000 * SEEK_POLICY.absoluteLimitFactor);
    expect(limitReason(moving, 61000, 20000)).toBe('absolute');
  });
});

describe('page script rebounds (follow-bottom pages such as ChatGPT)', () => {
  const write = (
    over: Partial<{ toTop: number | null; blocked: boolean; preservesView: boolean }>,
  ) => ({
    toTop: 70994.7,
    blocked: false,
    preservesView: false,
    ...over,
  });

  it('attributes a rebound to the page when a page write moved the view away from the top', () => {
    expect(isPageRebound({ kind: 'rebounded', fromTop: 0, writes: [write({})] })).toBe(true);
    expect(isPageRebound({ kind: 'rebounded', fromTop: 0, writes: [write({ toTop: null })] })).toBe(
      true,
    );
  });

  it('does not attribute rebounds that no page write explains', () => {
    expect(isPageRebound({ kind: 'rebounded', fromTop: 0, writes: [] })).toBe(false);
    // A write that keeps the visible content in place compensates a height change.
    expect(
      isPageRebound({ kind: 'rebounded', fromTop: 0, writes: [write({ preservesView: true })] }),
    ).toBe(false);
    // Blocked writes did not move anything, and a write towards the top is no rebound.
    expect(
      isPageRebound({ kind: 'rebounded', fromTop: 0, writes: [write({ blocked: true })] }),
    ).toBe(false);
    expect(
      isPageRebound({ kind: 'rebounded', fromTop: 5000, writes: [write({ toTop: 4000 })] }),
    ).toBe(false);
  });

  it('does not attribute pushes other than rebounds', () => {
    for (const kind of ['adjusted', 'extended_above', 'partial', 'advanced'] as const) {
      expect(isPageRebound({ kind, fromTop: 0, writes: [write({})] })).toBe(false);
    }
  });

  it('allows one more direct jump once the page writes are held, then climbs after a rebound', () => {
    let s = createSeek(641, 75586, 0);
    s = recordEvent(s, {
      kind: 'pushed',
      push: 'rebounded',
      attempt: 1,
      shiftPx: 70994.7,
      after: 70994.7,
      now: 900,
    });
    expect(s.mode).toBe('climb');
    expect(s.jumpRebounds).toBe(1);
    s = recordEvent(s, { kind: 'guarded', attempt: 1, now: 950 });
    expect(s.mode).toBe('jump');
    expect(s.pageGuardAt).toBe(1);
    expect(nextTarget(s, 70994.7)).toBe(0);
    // The guard holds page writes only: a later rebound (by the browser) switches to climbing.
    s = recordEvent(s, {
      kind: 'move',
      result: 'rebounded',
      attempt: 2,
      stepPx: 70994.7,
      after: 70994.7,
      shiftPx: 70994.7,
      now: 2000,
    });
    expect(s.mode).toBe('climb');
    expect(s.jumpRebounds).toBe(2);
    expect(s.pageGuardAt).toBe(1);
    // A second engagement does not move the recorded attempt.
    s = recordEvent(s, { kind: 'guarded', attempt: 5, now: 3000 });
    expect(s.pageGuardAt).toBe(1);
  });

  it('starts without a page guard and does not count the engagement as progress', () => {
    const s = createSeek(641, 75586, 0);
    expect(s.pageGuardAt).toBeNull();
    const guarded = recordEvent(s, { kind: 'guarded', attempt: 0, now: 5000 });
    expect(guarded.lastProgressAt).toBe(0);
    expect(guarded.bestTop).toBe(75586);
  });
});
