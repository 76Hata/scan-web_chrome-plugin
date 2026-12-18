// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  isHoldableContraction,
  isRestoredByGrowth,
  isSplittable,
  MAX_CONTRACTION_DEVICE_PX,
  MIN_SPLIT_DELTA_PX,
  splitPoint,
} from '../src/features/scrollCapture/repair';
import type { SeamResult } from '../src/features/scrollCapture/seam';

const seam = (kind: SeamResult['kind'], offset = 695, pixelExact?: boolean): SeamResult => ({
  kind,
  offset,
  score: 0,
  overlap: 174,
  ...(pixelExact === undefined
    ? {}
    : {
        overlapCheck: {
          stripKind: 'corrected',
          resolved: true,
          pixelExact,
          consistentShifts: 1,
          undecidedShifts: 0,
          texturePx: 100,
        },
      }),
});

describe('contraction that is held back', () => {
  const base = { heightDelta: -26, scale: 1.5, seam: seam('exact'), stable: true };

  it('accepts the 26 CSS px contraction of the real run', () => {
    expect(isHoldableContraction(base)).toBe(true);
  });

  it.each([
    ['the seam is not exact', { seam: seam('corrected') }],
    ['the frame is not stable', { stable: false }],
    ['the page grew', { heightDelta: 26 }],
    ['the height did not change', { heightDelta: 0 }],
    [
      'the contraction is larger than the limit',
      { heightDelta: -(MAX_CONTRACTION_DEVICE_PX / 1.5 + 1) },
    ],
  ])('rejects it when %s', (_name, change) => {
    expect(isHoldableContraction({ ...base, ...change })).toBe(false);
  });
});

describe('growth that restores the held height', () => {
  const base = {
    heldHeight: 128_047,
    scrollHeight: 128_047,
    heightDelta: 26,
    scale: 1.5,
    delta: 695,
    seam: seam('corrected', 656, true),
    stable: true,
  };

  it('accepts a pixel-exact correction equal to the rows the page grew', () => {
    expect(isRestoredByGrowth(base)).toBe(true);
  });

  it.each([
    ['the height differs from the held one', { scrollHeight: 128_048 }],
    ['the correction is not pixel exact', { seam: seam('corrected', 656, false) }],
    ['the correction differs from the growth', { seam: seam('corrected', 650, true) }],
    ['the seam is exact', { seam: seam('exact') }],
    ['the frame is not stable', { stable: false }],
    ['the page shrank', { heightDelta: -26 }],
  ])('rejects it when %s', (_name, change) => {
    expect(isRestoredByGrowth({ ...base, ...change })).toBe(false);
  });
});

describe('seam that is retaken in smaller steps', () => {
  it('only splits an ambiguous seam of a stable frame with room for two steps', () => {
    expect(isSplittable(seam('ambiguous'), 695, true, 0)).toBe(true);
    expect(isSplittable(seam('ambiguous'), MIN_SPLIT_DELTA_PX, true, 0)).toBe(true);
    expect(isSplittable(seam('ambiguous'), MIN_SPLIT_DELTA_PX - 1, true, 0)).toBe(false);
    expect(isSplittable(seam('ambiguous'), 695, false, 0)).toBe(false);
    expect(isSplittable(seam('ambiguous'), 695, true, -26)).toBe(false);
    expect(isSplittable(seam('blank'), 695, true, 0)).toBe(false);
    expect(isSplittable(seam('mismatch'), 695, true, 0)).toBe(false);
  });

  it('splits halfway between the two scroll positions', () => {
    expect(splitPoint(100, 563)).toBe(331.5);
  });
});
