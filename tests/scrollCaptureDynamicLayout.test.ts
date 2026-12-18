// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { DEFAULT_RUNNER_OPTIONS, runScrollCapture } from '../src/features/scrollCapture/runner';
import {
  BAND_ROWS,
  DPR,
  PAGE_CSS_HEIGHT,
  REAL_OPTIONS,
  REAL_WOBBLES,
  rowSignature,
  SimulatedPage,
  STEP_DEVICE_ROWS,
  VIEWPORT,
  type PageOptions,
} from './helpers/simulatedScrollPage';

const OPTIONS = { ...DEFAULT_RUNNER_OPTIONS, regionToken: 'region', captureIntervalMs: 0 };

async function capture(options: PageOptions) {
  const page = new SimulatedPage(options);
  const rows: number[] = [];
  const result = await runScrollCapture(page.ports(rows), OPTIONS);
  return { page, rows, result };
}

/** Index of the first output row that differs from `expected`, or -1 when all rows agree. */
function firstDifference(rows: number[], expected: (row: number) => number) {
  for (let row = 0; row < rows.length; row++) if (rows[row] !== expected(row)) return row;
  return -1;
}

type Report = {
  coverage: {
    frames: number;
    outputRows: number;
    expectedRows: number;
    repairs: { kind: string; outcome: string; deltaPx: number }[];
  };
  seams: { exact: number; corrected: number; ambiguous: number; gap: number; mismatch: number };
};

const reportOf = (result: { report: Record<string, unknown> }) =>
  result.report as unknown as Report;

// A short page for the cases that do not need the full 276 frames.
const shortCss = (frames: number) =>
  Math.round(((frames - 1) * STEP_DEVICE_ROWS) / DPR) + VIEWPORT.height;
const wobbleAt = (shrink: number, grow: number, extra: object = {}) => ({
  shrinkAt: shrink * STEP_DEVICE_ROWS,
  growAt: grow * STEP_DEVICE_ROWS,
  displace: true,
  ...extra,
});

describe('capture of a page whose layout changes (real run: DPR 1.5, 276 frames)', () => {
  it('assembles every row once when the page contracts and grows back, and a seam needs a retake', async () => {
    const { page, rows, result } = await capture(REAL_OPTIONS);
    const report = reportOf(result);
    const expectedRows = BAND_ROWS + Math.round(page.maxTopDevice);

    expect(result.verdict).toEqual({ status: 'complete', reasons: [] });
    expect(report.coverage.outputRows).toBe(expectedRows);
    expect(report.coverage.expectedRows).toBe(expectedRows);
    expect(rows).toHaveLength(expectedRows);
    // The output is the settled page, row for row: nothing lost to the 26 CSS px contractions
    // and nothing doubled by the retakes.
    expect(firstDifference(rows, (row) => page.settledSignature(row))).toBe(-1);
    expect(report.seams).toMatchObject({ corrected: 0, ambiguous: 0, gap: 0, mismatch: 0 });
    expect(report.coverage.repairs.map((r) => [r.kind, r.outcome])).toEqual([
      ['split', 'verified'],
      ['height', 'verified'],
      ['height', 'verified'],
      ['height', 'verified'],
    ]);
    expect(
      report.coverage.repairs.filter((r) => r.kind === 'height').map((r) => r.deltaPx),
    ).toEqual([39, 39, 39]);
  }, 120_000);

  it('keeps a page contraction that never grows back and assembles the contracted page', async () => {
    const frames = 40;
    const { page, rows, result } = await capture({
      cssHeight: shortCss(frames),
      wobbles: [wobbleAt(20, 9999, { permanent: true })],
    });
    const report = reportOf(result);

    expect(result.verdict).toEqual({ status: 'complete', reasons: [] });
    expect(report.coverage.outputRows).toBe(report.coverage.expectedRows);
    expect(firstDifference(rows, (row) => rowSignature(page.seen(row, 10)))).toBe(-1);
    expect(report.coverage.repairs).toEqual([]);
  });

  it('keeps the incomplete verdict when the page contracts again each time the walk returns', async () => {
    const frames = 40;
    const { rows, result } = await capture({
      cssHeight: shortCss(frames),
      wobbles: [wobbleAt(20, 24, { recurring: true })],
    });
    const report = reportOf(result);

    expect(result.verdict.status).toBe('incomplete');
    expect(result.verdict.reasons).toContain('corrected_coverage_mismatch');
    expect(report.coverage.repairs.map((r) => [r.kind, r.outcome])).toEqual([
      ['height', 'abandoned'],
    ]);
    // The walk went on after the failed check, and the missing rows are the 39 that moved.
    expect(report.coverage.expectedRows - report.coverage.outputRows).toBe(39);
    expect(rows).toHaveLength(report.coverage.outputRows);
    expect(report.coverage.frames).toBeLessThan(frames + 12);
  });

  it('gives up the retake, and goes on with the walk, when the page keeps moving the scroll position', async () => {
    const frames = 40;
    const { page, rows, result } = await capture({
      cssHeight: shortCss(frames),
      wobbles: [wobbleAt(20, 24, { stubborn: 3 })],
    });
    const report = reportOf(result);

    expect(result.report.stopReason).toBeNull();
    expect(result.verdict).toEqual({ status: 'complete', reasons: [] });
    expect(report.coverage.repairs.map((r) => [r.kind, r.outcome])).toEqual([
      ['height', 'abandoned'],
    ]);
    expect(report.coverage.outputRows).toBe(report.coverage.expectedRows);
    expect(firstDifference(rows, (row) => page.settledSignature(row))).toBe(-1);
  });

  it('does not repair a growth that differs from the shift the pixels show', async () => {
    const { result } = await capture({
      cssHeight: shortCss(40),
      wobbles: [wobbleAt(20, 24, { displace: false, reportedGrowCss: 30 })],
    });
    const report = reportOf(result);

    expect(result.verdict.status).toBe('incomplete');
    expect(result.verdict.reasons).toContain('corrected_coverage_mismatch');
    expect(report.coverage.repairs).toEqual([]);
    expect(report.coverage.expectedRows - report.coverage.outputRows).toBe(39);
  });
});

describe('a seam that the first capture cannot place', () => {
  it('is confirmed by retaking the interval in smaller steps', async () => {
    const { page, rows, result } = await capture({
      cssHeight: shortCss(30),
      sparseAtFrame: 10,
      transientAtFrame: 11,
    });
    const report = reportOf(result);

    expect(result.verdict).toEqual({ status: 'complete', reasons: [] });
    expect(report.seams.ambiguous).toBe(0);
    expect(report.coverage.repairs.map((r) => [r.kind, r.outcome])).toEqual([
      ['split', 'verified'],
    ]);
    expect(report.coverage.outputRows).toBe(report.coverage.expectedRows);
    expect(firstDifference(rows, (row) => page.settledSignature(row))).toBe(-1);
  });

  it('stays ambiguous, within a fixed number of retakes, when the content repeats', async () => {
    const frames = 40;
    const { result } = await capture({ cssHeight: shortCss(frames), period: 6 });
    const report = reportOf(result);

    expect(result.verdict.status).toBe('incomplete');
    expect(result.verdict.reasons).toContain('seam_ambiguous');
    expect(report.coverage.repairs.length).toBeLessThanOrEqual(24);
    expect(report.coverage.repairs.every((r) => r.outcome !== 'verified')).toBe(true);
    expect(report.coverage.frames).toBeLessThan(frames * 3);
  });
});

describe('simulated page', () => {
  it('reports the geometry of the real run', () => {
    const page = new SimulatedPage(REAL_OPTIONS);
    expect(page.maxTopDevice).toBe(Math.round((PAGE_CSS_HEIGHT - VIEWPORT.height) * DPR));
    expect(REAL_WOBBLES).toHaveLength(3);
  });
});
