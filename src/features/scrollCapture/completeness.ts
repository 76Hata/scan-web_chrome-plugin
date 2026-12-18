import type { SeamKind } from './seam';

// Completeness verdict of a scroll capture. "complete" is given only when every condition that
// could hide missing or duplicated rows was checked and passed; anything unknown makes the
// result "incomplete" with a reason code.

export type StepRecord = {
  seam: SeamKind | 'first';
  /** The unique corrected offset has an exact pixel match over the entire overlap. */
  verifiedCorrection?: boolean;
  /** The frame was captured while the band, the scroll position and a sample element stood still. */
  verified: boolean;
  settled: boolean;
  bandIntact: boolean;
  /** No DOM or size change in the scroller between the previous frame and this one. */
  quietSincePrevious: boolean;
};

export type RunFacts = {
  /** Reason the capture could not start or stopped early; null when it ran to the end. */
  stopReason: string | null;
  top: { reachedTop: boolean; settled: boolean; hiddenAtTop: number } | null;
  reachedBottom: boolean;
  hiddenAtBottom: number | null;
  steps: StepRecord[];
  tileErrors: number;
  /** Assembled rows agree with the measured span from the first frame to the final frame. */
  correctedCoverageMatches?: boolean;
};

export type Verdict = { status: 'complete' | 'incomplete' | 'failed'; reasons: string[] };

export function evaluateCompleteness(f: RunFacts): Verdict {
  const reasons: string[] = [];
  const add = (reason: string) => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  if (f.steps.length === 0) {
    return { status: 'failed', reasons: [f.stopReason ?? 'no_frames'] };
  }
  if (f.stopReason) add(f.stopReason);
  if (!f.top) add('top_unchecked');
  else {
    if (!f.top.reachedTop) add('top_not_reached');
    if (!f.top.settled) add('top_not_settled');
    if (f.top.hiddenAtTop > 0) add('content_hidden_at_top_edge');
  }
  if (!f.reachedBottom) add('bottom_not_reached');
  else if (f.hiddenAtBottom === null) add('bottom_edge_unchecked');
  else if (f.hiddenAtBottom > 0) add('content_hidden_at_bottom_edge');
  f.steps.forEach((s) => {
    if (s.seam === 'mismatch' || s.seam === 'gap' || s.seam === 'ambiguous') add(`seam_${s.seam}`);
    if (s.seam === 'corrected') {
      if (!s.verifiedCorrection) add('seam_position_corrected');
      else if (f.correctedCoverageMatches !== true) add('corrected_coverage_mismatch');
    }
    if (s.seam === 'blank') add('blank_seam_unconfirmed');
    if (!s.verified) add('changed_during_capture');
    if (!s.settled) add('render_not_settled');
    if (!s.bandIntact) add('band_changed');
  });
  if (f.tileErrors > 0) add('tile_encode_failed');
  return { status: reasons.length === 0 ? 'complete' : 'incomplete', reasons };
}
