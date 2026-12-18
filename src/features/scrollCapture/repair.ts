import type { SeamResult } from './seam';

// Local repairs of a scroll capture. The runner takes two kinds of detours, each of which is
// confirmed by the same seam checks as an ordinary frame:
//
// - split: a seam the first capture could not place is retaken in two smaller steps, so every
//   pair of frames shares more rows.
// - height: the page contracted by a few rows and grew back above the view. The frames taken
//   while it was contracted are held back, and once the page has its old height again they are
//   captured once more at the same scroll positions.
//
// Limits keep a page that never settles from turning a capture into an endless loop.

/** Repairs one capture may start. */
export const MAX_REPAIRS = 24;
/** Frames kept out of the output while a contraction is open (memory: one frame each). */
export const MAX_HELD_FRAMES = 6;
/** A held frame larger than this is not worth the memory. */
export const MAX_HELD_FRAME_BYTES = 6 * 1024 * 1024;
/** Largest contraction (device px) that is held back; larger ones are ordinary content changes. */
export const MAX_CONTRACTION_DEVICE_PX = 48;
/** A seam closer than this (device px) cannot be split into two usable steps. */
export const MIN_SPLIT_DELTA_PX = 32;
/** Number of times one seam is halved: its end point is reached in at most 2^depth steps. */
export const MAX_SPLIT_DEPTH = 2;

export type RepairOutcome = 'open' | 'verified' | 'abandoned';

export type Repair = {
  kind: 'split' | 'height';
  /** Frame index that triggered the repair. */
  frame: number;
  /** First frame index that is taken again or replaced. */
  start: number;
  /** Seam distance (split) or the displacement the grown page caused (height), in device px. */
  deltaPx: number;
  outcome: RepairOutcome;
};

type Contraction = { heightDelta: number; scale: number; seam: SeamResult; stable: boolean };

/** A small contraction at a seam that is confirmed at the measured offset. */
export function isHoldableContraction({ heightDelta, scale, seam, stable }: Contraction) {
  return (
    stable &&
    seam.kind === 'exact' &&
    heightDelta < 0 &&
    -heightDelta * scale <= MAX_CONTRACTION_DEVICE_PX
  );
}

type Growth = {
  heldHeight: number;
  scrollHeight: number;
  heightDelta: number;
  scale: number;
  delta: number;
  seam: SeamResult;
  stable: boolean;
};

/**
 * The page has the height it had before the contraction, and the seam moved by exactly the rows
 * the growth added, with every pixel of the shared rows confirming it.
 */
export function isRestoredByGrowth(g: Growth) {
  return (
    g.stable &&
    g.scrollHeight === g.heldHeight &&
    g.heightDelta > 0 &&
    g.seam.kind === 'corrected' &&
    g.seam.overlapCheck?.pixelExact === true &&
    g.delta - g.seam.offset === Math.round(g.heightDelta * g.scale)
  );
}

/** A seam that stays unplaced although nothing else about the frame is unstable. */
export function isSplittable(
  seam: SeamResult,
  delta: number,
  stable: boolean,
  heightDelta: number,
) {
  return stable && heightDelta === 0 && seam.kind === 'ambiguous' && delta >= MIN_SPLIT_DELTA_PX;
}

/** Scroll position (CSS px) halfway between two frames. */
export const splitPoint = (from: number, to: number) => (from + to) / 2;
