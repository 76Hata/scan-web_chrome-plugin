// Pixel check of the overlap between two consecutive frames of the visible band.

export type Pixels = { width: number; height: number; data: Uint8ClampedArray };

export type SeamKind = 'exact' | 'corrected' | 'blank' | 'ambiguous' | 'mismatch' | 'gap';

export type SeamResult = {
  kind: SeamKind;
  /** Rows from the top of the previous frame to the top of the next frame (device px). */
  offset: number;
  /** Mean absolute RGB difference (0-255) at the chosen offset; null when not compared. */
  score: number | null;
  /** Rows shared by the two frames at the measured scroll offset. */
  overlap: number;
  /** Check of the whole overlap, run when the middle strip did not establish the measured offset. */
  overlapCheck?: OverlapCheck;
};

export type OverlapCheck = {
  /** Result of the middle strip that triggered the check. */
  stripKind: 'blank' | 'ambiguous' | 'corrected';
  /** True when the measured offset is confirmed or a unique correction is confirmed. */
  resolved: boolean;
  /** Byte-for-byte equality across the full corrected overlap, including the edges. */
  pixelExact?: boolean;
  /** Offset proposed by the strip when it picked a correction. */
  candidateOffset?: number;
  /** Offsets whose differing pixels stayed within the noise allowance. */
  consistentShifts: number;
  /** Offsets that neither matched nor differed clearly. */
  undecidedShifts: number;
  /** Pixels with vertical texture in the compared rows at the chosen offset. */
  texturePx: number;
};

export type SeamOptions = {
  /** Largest correction searched in either direction (device px). */
  searchPx?: number;
  /** Mean absolute difference accepted as identical. */
  tolerance?: number;
  /** Fewer shared rows than this cannot be verified. */
  minOverlap?: number;
  /** Every n-th column is compared. */
  columnStep?: number;
  /** A strip whose luminance varies less than this has no texture to align. */
  blankRange?: number;
  /** Whole-overlap check: RGB difference (sum of the three channels) counted as a different pixel. */
  pixelThreshold?: number;
  /** Whole-overlap check: rows next to each frame edge that are not compared. */
  edgeRows?: number;
  /** Whole-overlap check: fewer textured pixels than this cannot decide an offset. */
  minTexturePx?: number;
  /** Set to false to report the strip result without the whole-overlap check. */
  checkOverlap?: boolean;
};

const DEFAULTS: Required<SeamOptions> = {
  searchPx: 48,
  tolerance: 2.5,
  minOverlap: 16,
  columnStep: 3,
  blankRange: 6,
  pixelThreshold: 24,
  edgeRows: 4,
  minTexturePx: 24,
  checkOverlap: true,
};

function matchesAllOverlapPixels(prev: Pixels, next: Pixels, offset: number) {
  if (prev.width !== next.width || prev.height !== next.height) return false;
  const rowBytes = prev.width * 4;
  const start = offset * rowBytes;
  const count = (prev.height - offset) * rowBytes;
  for (let i = 0; i < count; i++) {
    if (prev.data[start + i] !== next.data[i]) return false;
  }
  return true;
}

/**
 * Compares the shared rows of `prev` and `next` when `next` was taken `delta` rows further down.
 * A strip from the middle of the overlap in `prev` is compared with `next` at the measured
 * offset and, if that fails, at offsets up to `searchPx` rows away.
 *
 * - `exact`: the strip matches at the measured offset.
 * - `corrected`: it matches at exactly one other offset; `offset` is the corrected value.
 * - `blank`: the strip has no texture and matches at the measured offset, so only the scroll
 *   position supports the alignment.
 * - `ambiguous`: it matches at several offsets other than the measured one.
 * - `mismatch`: it matches nowhere in the searched range.
 * - `gap`: the frames share too few rows to compare (or `next` is above `prev`).
 *
 * A `blank`, `ambiguous`, or `corrected` strip is checked again over the whole overlap.
 * When that check leaves exactly one offset, the seam becomes `exact` (the measured offset) or
 * `corrected` (another offset); otherwise the strip result is kept.
 */
export function matchSeam(
  prev: Pixels,
  next: Pixels,
  delta: number,
  options: SeamOptions = {},
): SeamResult {
  const o = { ...DEFAULTS, ...options };
  const width = Math.min(prev.width, next.width);
  const height = Math.min(prev.height, next.height);
  const overlap = height - delta;
  if (delta < 0 || overlap < o.minOverlap) {
    return { kind: 'gap', offset: delta, score: null, overlap: Math.max(0, overlap) };
  }
  // prev row r shows the same content as next row r - delta (+ e when corrected by e rows).
  const reach = Math.max(0, Math.min(o.searchPx, Math.floor((overlap - 8) / 2)));
  const from = delta + reach;
  const to = height - reach;
  const columns: number[] = [];
  for (let x = 0; x < width; x += o.columnStep) columns.push(x);

  const score = (shift: number, limit = Infinity) => {
    let sum = 0;
    let count = 0;
    for (let r = from; r < to; r++) {
      const prevRow = r * prev.width * 4;
      const nextRow = (r - delta + shift) * next.width * 4;
      for (const x of columns) {
        const p = prevRow + x * 4;
        const n = nextRow + x * 4;
        sum +=
          Math.abs(prev.data[p]! - next.data[n]!) +
          Math.abs(prev.data[p + 1]! - next.data[n + 1]!) +
          Math.abs(prev.data[p + 2]! - next.data[n + 2]!);
        count += 3;
      }
      if (sum / ((to - from) * columns.length * 3) > limit) return Infinity;
    }
    return count === 0 ? Infinity : sum / count;
  };

  let lumaMin = 255;
  let lumaMax = 0;
  for (let r = from; r < to; r++) {
    for (const x of columns) {
      const p = (r * prev.width + x) * 4;
      const luma = 0.299 * prev.data[p]! + 0.587 * prev.data[p + 1]! + 0.114 * prev.data[p + 2]!;
      lumaMin = Math.min(lumaMin, luma);
      lumaMax = Math.max(lumaMax, luma);
    }
  }
  const blank = lumaMax - lumaMin <= o.blankRange;

  const decide = (
    stripKind: OverlapCheck['stripKind'],
    fallback: SeamResult,
    candidateOffset?: number,
  ): SeamResult => {
    if (!o.checkOverlap) return fallback;
    const check = resolveOverWholeOverlap(prev, next, delta, reach, o);
    const overlapCheck: OverlapCheck = {
      stripKind,
      ...(candidateOffset === undefined ? {} : { candidateOffset }),
      resolved: check.shift !== null,
      consistentShifts: check.consistent,
      undecidedShifts: check.undecided,
      texturePx: check.texturePx,
    };
    if (check.shift === null) return { ...fallback, overlapCheck };
    const offset = delta - check.shift;
    if (check.shift !== 0) {
      overlapCheck.pixelExact = matchesAllOverlapPixels(prev, next, offset);
    }
    return {
      kind: check.shift === 0 ? 'exact' : 'corrected',
      offset,
      score: score(check.shift),
      overlap,
      overlapCheck,
    };
  };

  const atMeasured = score(0);
  if (blank && atMeasured <= o.tolerance) {
    return decide('blank', { kind: 'blank', offset: delta, score: atMeasured, overlap });
  }
  const matches: Array<{ shift: number; value: number }> =
    atMeasured <= o.tolerance ? [{ shift: 0, value: atMeasured }] : [];
  for (let shift = -reach; shift <= reach; shift++) {
    if (shift === 0) continue;
    const value = score(shift, o.tolerance * 4);
    if (value <= o.tolerance) matches.push({ shift, value });
  }
  if (matches.length === 0) {
    return { kind: 'mismatch', offset: delta, score: atMeasured, overlap };
  }
  matches.sort((a, b) => a.value - b.value);
  const best = matches[0]!;
  // A second match a few rows away means a repeating pattern, not a unique position.
  const ambiguous = matches.some((m) => Math.abs(m.shift - best.shift) >= 3);
  if (ambiguous) {
    return decide('ambiguous', { kind: 'ambiguous', offset: delta, score: best.value, overlap });
  }
  if (best.shift !== 0) {
    return decide(
      'corrected',
      { kind: 'ambiguous', offset: delta, score: atMeasured, overlap },
      delta - best.shift,
    );
  }
  return { kind: 'exact', offset: delta, score: best.value, overlap };
}

/**
 * Compares every row the two frames share at each offset within `reach`, all columns, counting
 * pixels that differ by more than `pixelThreshold`. Identical renderings differ in no pixel, while
 * a wrong offset moves text, icons and borders onto other rows. An offset is consistent when its
 * differing pixels stay within max(4, 1% of the textured pixels), and ruled out when they reach
 * max(minTexturePx, 4 times that allowance). The result is unique only when the consistent offsets
 * lie within 2 rows of each other, every other offset is ruled out and the chosen comparison
 * holds at least `minTexturePx` textured pixels. A correction requires a single matching offset.
 * Rows next to the frame edges are skipped because
 * the band edge can be blended with what lies outside it.
 */
function resolveOverWholeOverlap(
  prev: Pixels,
  next: Pixels,
  delta: number,
  reach: number,
  o: Required<SeamOptions>,
) {
  const width = Math.min(prev.width, next.width);
  const height = Math.min(prev.height, next.height);
  const t = o.pixelThreshold;
  const edge = o.edgeRows;
  const differs = (a: Pixels, ai: number, b: Pixels, bi: number) =>
    Math.abs(a.data[ai]! - b.data[bi]!) +
      Math.abs(a.data[ai + 1]! - b.data[bi + 1]!) +
      Math.abs(a.data[ai + 2]! - b.data[bi + 2]!) >
    t;
  // Textured pixels of `prev` per row: pixels that differ from the row above or below.
  const firstRow = Math.max(0, delta - reach);
  const texture = new Float64Array(height + 1);
  for (let r = 0; r < height; r++) {
    let count = 0;
    if (r >= firstRow) {
      const row = r * prev.width * 4;
      for (let x = 0; x < width; x++) {
        const p = row + x * 4;
        if (
          (r > 0 && differs(prev, p, prev, p - prev.width * 4)) ||
          (r < height - 1 && differs(prev, p, prev, p + prev.width * 4))
        ) {
          count++;
        }
      }
    }
    texture[r + 1] = texture[r]! + count;
  }
  const consistent: Array<{ shift: number; diff: number; texture: number }> = [];
  let undecided = 0;
  for (let shift = -reach; shift <= reach; shift++) {
    // prev row r shows the content of next row r - delta + shift.
    const from = Math.max(edge, delta - shift + edge);
    const to = Math.min(height - edge, height + delta - shift - edge);
    if (delta - shift < 0) continue;
    if (to - from < o.minOverlap) {
      undecided++;
      continue;
    }
    const textured = texture[to]! - texture[from]!;
    const allowance = Math.max(4, textured * 0.01);
    const ruledOut = Math.max(o.minTexturePx, allowance * 4);
    let diff = 0;
    for (let r = from; r < to && diff < ruledOut; r++) {
      const p0 = r * prev.width * 4;
      const n0 = (r - delta + shift) * next.width * 4;
      for (let x = 0; x < width; x++) {
        if (differs(prev, p0 + x * 4, next, n0 + x * 4)) diff++;
      }
    }
    if (diff <= allowance) consistent.push({ shift, diff, texture: textured });
    else if (diff < ruledOut) undecided++;
  }
  consistent.sort((a, b) => a.diff - b.diff || Math.abs(a.shift) - Math.abs(b.shift));
  const best = consistent[0];
  const unique =
    best !== undefined &&
    undecided === 0 &&
    best.texture >= o.minTexturePx &&
    (best.shift === 0
      ? consistent.every((c) => Math.abs(c.shift) <= 2)
      : consistent.length === 1 && delta - best.shift > 0);
  return {
    shift: unique ? best.shift : null,
    consistent: consistent.length,
    undecided,
    texturePx: best?.texture ?? 0,
  };
}
