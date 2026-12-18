// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { TileWriter, planAppend, tileHeightFor } from '../src/features/scrollCapture/assembly';
import { evaluateCompleteness } from '../src/features/scrollCapture/completeness';
import { matchSeam } from '../src/features/scrollCapture/seam';
import {
  DEFAULT_RUNNER_OPTIONS,
  runScrollCapture,
  type AgentPort,
} from '../src/features/scrollCapture/runner';
import type { AgentCommands } from '../src/features/scrollCapture/agent';

function frame(top: number, value: (row: number) => number) {
  const width = 10;
  const height = 100;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let row = 0; row < height; row++)
    data.fill(value(top + row), row * width * 4, (row + 1) * width * 4);
  return { width, height, data };
}
const color = (row: number) => (row * row * 17 + row * 43) % 251;

describe('scroll capture evidence', () => {
  it('uses up to 8192 rows within the 32 MiB RGBA tile budget', () => {
    expect(tileHeightFor(900)).toBe(8192);
    expect(tileHeightFor(1920)).toBe(4369);
    expect(tileHeightFor(3840)).toBe(2184);
  });
  it('writes each row exactly once across PNG tile boundaries', async () => {
    const first = frame(0, color);
    const second = frame(80, color);
    const seam = matchSeam(first, second, 80);
    expect(seam.kind).toBe('exact');
    let open = 0;
    const writer = new TileWriter(
      first.width,
      () => {
        open++;
        expect(open).toBe(1);
        const values: number[] = [];
        return {
          put(image, source, rows) {
            for (let row = source; row < source + rows; row++)
              values.push(image.data[row * image.width * 4]!);
          },
          async encode() {
            return new Blob([new Uint8Array(values)]);
          },
          release() {
            open--;
          },
        };
      },
      64,
    );
    await writer.append(first, 0, first.height);
    const { from, to } = planAppend(seam, second.height);
    await writer.append(second, from, to);
    const tiles = await writer.finish();
    expect(tiles.map((tile) => tile.height)).toEqual([64, 64, 52]);
    const output = new Blob(tiles.map((tile) => tile.blob!));
    expect(new Uint8Array(await output.arrayBuffer())).toEqual(
      Uint8Array.from({ length: 180 }, (_, row) => color(row)),
    );
    expect(open).toBe(0);
  });

  it.each(['blank', 'ambiguous', 'corrected', 'mismatch', 'gap'] as const)(
    'marks %s seams incomplete',
    (seam) => {
      expect(
        evaluateCompleteness({
          stopReason: null,
          top: { reachedTop: true, settled: true, hiddenAtTop: 0 },
          reachedBottom: true,
          hiddenAtBottom: 0,
          tileErrors: 0,
          steps: [
            { seam, verified: true, settled: true, bandIntact: true, quietSincePrevious: true },
          ],
        }).status,
      ).toBe('incomplete');
    },
  );

  it('detects repeated matching rows even at the measured offset', () => {
    const repeat = (row: number) => (row % 4) * 80;
    expect(matchSeam(frame(0, repeat), frame(80, repeat), 80).kind).toBe('ambiguous');
  });
});

describe('capture start gate', () => {
  it.each([
    { reachedTop: false, settled: false, reason: 'top_scroll_no_movement' },
    { reachedTop: false, settled: false, reason: 'top_scroll_rebounded' },
    { reachedTop: true, settled: false, reason: 'top_visible_content_unstable' },
  ])('reports $reason and restores without taking a frame', async (top) => {
    const agent = vi.fn(async (command: keyof AgentCommands) => {
      if (command === 'prepare')
        return {
          ok: true,
          band: { top: 0, left: 0, right: 900, bottom: 579 },
          viewport: { width: 900, height: 631 },
          bandOffset: 0,
          devicePixelRatio: 1.5,
          scroll: { top: 28321.3, height: 32954, maxTop: 32323 },
        };
      if (command === 'start')
        return {
          ok: true,
          ...top,
          scrollHeight: 28901,
          maxTop: 28270,
          heightChanges: 27,
          finalScrollTop: top.reachedTop ? 0 : 28270,
          waitedMs: 20000,
          attempts: [],
        };
      if (command === 'finish')
        return {
          ok: true,
          restoration: { restored: true, errorPx: 0, method: 'anchor' },
        };
      throw new Error('unexpected capture command');
    });
    const ports = {
      agent: agent as AgentPort,
      captureVisible: vi.fn(),
      crop: vi.fn(),
      release: vi.fn(),
      createSurface: vi.fn(),
      now: () => 0,
      shouldStop: () => false,
    };
    const result = await runScrollCapture(ports, {
      ...DEFAULT_RUNNER_OPTIONS,
      captureIntervalMs: 600,
    });
    expect(agent.mock.calls.map(([command]) => command)).toEqual(['prepare', 'start', 'finish']);
    expect(ports.captureVisible).not.toHaveBeenCalled();
    expect(result.tiles).toEqual([]);
    expect(result.report).toMatchObject({
      status: 'failed',
      stopReason: top.reason,
      coverage: { frames: 0, contentFrom: null, contentTo: null },
      restore: { restored: true },
    });
  });
});

// A wide band that is mostly background, like a chat column inside a wide scroller.
type Paint = (row: number, x: number) => [number, number, number];
function band(top: number, paint: Paint, width = 240, height = 290) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let r = 0; r < height; r++)
    for (let x = 0; x < width; x++) {
      const [red, green, blue] = paint(top + r, x);
      data.set([red, green, blue, 255], (r * width + x) * 4);
    }
  return { width, height, data };
}
const WHITE: [number, number, number] = [255, 255, 255];
const INK: [number, number, number] = [40, 40, 40];
// Icons near the top of the overlap, a pale bubble with vertical edges in the middle and a line
// of text at the bottom: the middle strip only sees the bubble edges, which match at any offset.
const sparseChat: Paint = (row, x) => {
  if (row >= 236 && row < 244 && x % 20 < 8 && x < 100) return INK;
  if (row >= 250 && row < 330 && x >= 120 && x < 220) {
    if (row >= 312 && row < 320 && x >= 130 && x < 200 && (x * 7 + row) % 5 < 2) return INK;
    return x === 120 || x === 219 ? [200, 200, 200] : [244, 244, 244];
  }
  return WHITE;
};

describe('seams the middle strip cannot fix (v3 measurement on ChatGPT, regression)', () => {
  // v3: 92 frames, 79 exact and 12 ambiguous seams; nothing in the report showed whether the
  // measured offset itself matched. The overlap here is 58 rows; the strip keeps its middle 18.
  it('marks the strip ambiguous and fixes the measured offset over the whole overlap', () => {
    const prev = band(0, sparseChat);
    const next = band(232, sparseChat);
    expect(matchSeam(prev, next, 232, { checkOverlap: false }).kind).toBe('ambiguous');
    const seam = matchSeam(prev, next, 232);
    expect(seam).toMatchObject({
      kind: 'exact',
      offset: 232,
      overlapCheck: {
        stripKind: 'ambiguous',
        resolved: true,
        consistentShifts: 1,
        undecidedShifts: 0,
      },
    });
  });

  it('finds the true offset when the measured one is a row off', () => {
    const prev = band(0, sparseChat);
    const next = band(231, sparseChat);
    expect(matchSeam(prev, next, 232, { checkOverlap: false }).kind).toBe('ambiguous');
    expect(matchSeam(prev, next, 232)).toMatchObject({ kind: 'corrected', offset: 231 });
  });

  it('keeps a strip blank when the whole overlap has no texture either', () => {
    const plain = () => WHITE;
    expect(matchSeam(band(0, plain), band(232, plain), 232)).toMatchObject({
      kind: 'blank',
      overlapCheck: { stripKind: 'blank', resolved: false },
    });
  });

  it('keeps a repeating pattern ambiguous', () => {
    const stripes: Paint = (row) => (row % 6 < 2 ? INK : WHITE);
    expect(matchSeam(band(0, stripes), band(232, stripes), 232)).toMatchObject({
      kind: 'ambiguous',
      overlapCheck: { resolved: false },
    });
  });

  it('keeps the seam ambiguous when the overlap changed between the frames', () => {
    const prev = band(0, sparseChat);
    // A caret-like mark appears in the overlap of the second frame only.
    const changed: Paint = (row, x) =>
      row >= 270 && row < 290 && x >= 60 && x < 63 ? INK : sparseChat(row, x);
    expect(matchSeam(prev, band(232, changed), 232)).toMatchObject({
      kind: 'ambiguous',
      overlapCheck: { resolved: false, consistentShifts: 0 },
    });
  });
});

describe('capture report (runner v9)', () => {
  it.each([
    [false, false],
    [true, false],
    [false, true],
  ])(
    'reports capture details with tile storage failure = %s and a displaced step = %s',
    async (storageFailed, displaced) => {
      let retried = false;
      // Every seam overlaps the same sparse content as above; the page grows below the band.
      const page: Paint = (row, x) => sparseChat(232 + (row % 232), x);
      let scrollTop = 500;
      let height = 1000;
      const restoration = {
        restored: false,
        method: 'numeric',
        errorPx: null,
        failureReason: 'anchor_not_found',
        original: {
          scrollTop: 500,
          scrollHeight: 1000,
          clientHeight: 290,
          bottomGap: 210,
          atBottom: false,
        },
        final: {
          scrollTop: 500,
          scrollHeight: 1050,
          clientHeight: 290,
          bottomGap: 260,
          atBottom: false,
        },
      };
      const agent = vi.fn(async (command: keyof AgentCommands, arg: { top?: number }) => {
        const maxTop = height - 290;
        if (command === 'prepare')
          return {
            ok: true,
            band: { top: 0, left: 0, right: 240, bottom: 290 },
            viewport: { width: 240, height: 290 },
            bandOffset: 0,
            devicePixelRatio: 1,
            scroll: { top: scrollTop, height, maxTop },
          };
        if (command === 'start') {
          scrollTop = 0;
          return {
            ok: true,
            reachedTop: true,
            settled: true,
            hiddenAtTop: 0,
            scrollHeight: height,
            maxTop,
            attempts: [],
            heldMs: 2010,
            strategy: {
              finalMode: 'climb',
              switchedToClimbAt: 0,
              jumpRebounds: 1,
              climbRebounds: 0,
            },
          };
        }
        if (command === 'step') {
          if (displaced && !retried && arg.top === 232) {
            retried = true;
            return {
              ok: true,
              scrollTop: 0,
              displacement: { requested: 232, immediate: 232, actual: 0, guarded: false },
            };
          }
          scrollTop = Math.min(arg.top ?? 0, maxTop);
          if (scrollTop > 400 && height === 1000) height = 1050;
          return {
            ok: true,
            scrollTop,
            scrollHeight: height,
            maxTop: height - 290,
            settled: true,
            bandIntact: true,
            changesSincePrevious: null,
          };
        }
        if (command === 'verify') return { ok: true, reasons: [], heightDeltaPx: 0 };
        if (command === 'bottom')
          return {
            ok: true,
            settled: true,
            scrollTop,
            scrollHeight: height,
            maxTop,
            changedSinceCapture: false,
            hiddenAtBottom: 0,
          };
        if (command === 'finish') return { ok: true, restoration, floatingRestored: 0 };
        throw new Error('unexpected capture command');
      });
      const rows: number[] = [];
      const result = await runScrollCapture(
        {
          agent: agent as unknown as AgentPort,
          captureVisible: async () => ({ width: 240, height: 290, top: scrollTop }),
          crop: (bitmap) => band((bitmap as unknown as { top: number }).top, page),
          release: () => {},
          createSurface: () => ({
            put(image, source, count) {
              for (let row = source; row < source + count; row++)
                rows.push(image.data[(row * image.width + 10) * 4]!);
            },
            encode: async () => new Blob(['png']),
            release() {},
          }),
          persistTile: async () => {
            if (storageFailed) throw new Error('storage full');
            return '0.png';
          },
          now: () => 0,
          shouldStop: () => false,
        },
        { ...DEFAULT_RUNNER_OPTIONS, captureIntervalMs: 0 },
      );
      expect(result.report).toMatchObject({
        runnerVersion: 9,
        changes: { displacedSteps: displaced ? 1 : 0 },
        top: {
          heldMs: 2010,
          strategy: { finalMode: 'climb', switchedToClimbAt: 0, jumpRebounds: 1, climbRebounds: 0 },
        },
        seams: {
          exact: 4,
          ambiguous: 0,
          overlapChecked: { ambiguous: 4, ambiguousResolved: 4, blank: 0, blankResolved: 0 },
        },
        heightChanges: {
          atPrepare: 1000,
          atWalkStart: 1000,
          atEnd: 1050,
          duringTopSeekPx: 0,
          duringWalkPx: 50,
          framesWithChange: 1,
          maxFrameDeltaPx: 50,
          changedFramesWithUnconfirmedSeam: 0,
        },
        restore: {
          restored: false,
          failureReason: 'anchor_not_found',
          final: { scrollHeight: 1050 },
        },
        status: storageFailed ? 'failed' : 'incomplete',
        reasons: storageFailed
          ? ['tile_storage_failed', 'restore_unconfirmed']
          : ['restore_unconfirmed'],
      });
      expect(result.tiles[0]?.blob).toBeNull();
      if (!storageFailed) expect(result.report).toMatchObject({ memory: { encodedBytes: 3 } });
      // The output holds each page row once, from the top to the end of the grown page.
      expect(rows).toEqual(Array.from({ length: 1050 }, (_, row) => page(row, 10)[0]));
    },
  );
});

describe('verification of a 39px correction', () => {
  const rows: Paint = (row) => [color(row), color(row + 15), color(row + 57)];

  const verdictFor = (seam: ReturnType<typeof matchSeam>, correctedCoverageMatches: boolean) =>
    evaluateCompleteness({
      stopReason: null,
      top: { reachedTop: true, settled: true, hiddenAtTop: 0 },
      reachedBottom: true,
      hiddenAtBottom: 0,
      steps: [
        {
          seam: seam.kind,
          verifiedCorrection: seam.overlapCheck?.pixelExact === true,
          verified: true,
          settled: true,
          bandIntact: true,
          quietSincePrevious: true,
        },
      ],
      tileErrors: 0,
      correctedCoverageMatches,
    });

  it('accepts a corrected seam with exact pixels and matching output coverage', () => {
    const seam = matchSeam(band(0, rows), band(189, rows), 150);
    expect(seam.overlapCheck?.pixelExact).toBe(true);
    expect(verdictFor(seam, true).status).toBe('complete');
    expect(verdictFor(seam, false)).toMatchObject({
      status: 'incomplete',
      reasons: ['corrected_coverage_mismatch'],
    });
  });

  it('rejects a candidate with a differing pixel near the overlap edge', () => {
    const next = band(189, rows);
    next.data[0] = next.data[0]! ^ 255;
    const seam = matchSeam(band(0, rows), next, 150);
    expect(seam).toMatchObject({
      kind: 'corrected',
      overlapCheck: { resolved: true, pixelExact: false },
    });
    expect(verdictFor(seam, true).status).toBe('incomplete');
  });

  it('keeps a missing overlap or a mismatched frame incomplete', () => {
    const first = band(0, rows);
    const gap = matchSeam(first, band(300, rows), 300);
    const mismatch = matchSeam(
      first,
      band(189, () => WHITE),
      150,
    );
    expect(gap.kind).toBe('gap');
    expect(mismatch.kind).toBe('mismatch');
    expect(verdictFor(gap, true).status).toBe('incomplete');
    expect(verdictFor(mismatch, true).status).toBe('incomplete');
  });

  it('accepts a unique correction and appends only unseen rows', () => {
    const first = band(0, rows);
    const next = band(189, rows);
    const seam = matchSeam(first, next, 150);
    expect(seam).toMatchObject({
      kind: 'corrected',
      offset: 189,
      overlapCheck: { resolved: true, consistentShifts: 1 },
    });
    const { from, to } = planAppend(seam, next.height);
    const pixels = (image: typeof first, start: number, end: number) =>
      Array.from({ length: end - start }, (_, i) => image.data[(start + i) * image.width * 4]);
    expect([...pixels(first, 0, first.height), ...pixels(next, from, to)]).toEqual(
      Array.from({ length: 479 }, (_, row) => color(row)),
    );
  });

  it('rejects the same central correction when the rest of the overlap disagrees', () => {
    const next = band(189, (row, x) => (row < 195 ? WHITE : rows(row, x)));
    const seam = matchSeam(band(0, rows), next, 150);
    expect(seam).toMatchObject({
      kind: 'ambiguous',
      offset: 150,
      overlapCheck: { stripKind: 'corrected', resolved: false },
    });
  });
});

describe('tile persistence', () => {
  const image = frame(0, color);
  const blob = new Blob(['png'], { type: 'image/png' });
  const makeSurface = () => ({ put: vi.fn(), encode: async () => blob, release: vi.fn() });

  it('retains keys and sizes instead of encoded blobs', async () => {
    const persist = vi.fn(async (index: number) => `${index}.png`);
    const writer = new TileWriter(image.width, makeSurface, 64, persist);
    await writer.append(image, 0, 100);
    expect(persist).toHaveBeenCalledExactlyOnceWith(0, blob);
    const tiles = await writer.finish();
    expect(tiles).toMatchObject([
      { index: 0, height: 64, blob: null, storageKey: '0.png', bytes: 3 },
      { index: 1, height: 36, blob: null, storageKey: '1.png', bytes: 3 },
    ]);
  });

  it('retains prior commits and stops writing following rows on storage failure', async () => {
    const persist = vi.fn(async (index: number) => {
      if (index === 1) throw new Error('storage full');
      return `${index}.png`;
    });
    const writer = new TileWriter(image.width, makeSurface, 32, persist);
    await writer.append(image, 0, 100);
    const tiles = await writer.finish();
    expect(persist).toHaveBeenCalledTimes(2);
    expect(tiles).toMatchObject([
      { index: 0, storageKey: '0.png', error: false },
      { index: 1, blob: null, error: true },
    ]);
  });
});
