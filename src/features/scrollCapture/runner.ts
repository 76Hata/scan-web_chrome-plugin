import type { AgentCommands, CaptureSettings } from './agent';
import { planAppend, TileWriter, type Surface, type Tile } from './assembly';
import { evaluateCompleteness, type StepRecord, type Verdict } from './completeness';
import {
  isHoldableContraction,
  isRestoredByGrowth,
  isSplittable,
  MAX_HELD_FRAME_BYTES,
  MAX_HELD_FRAMES,
  MAX_REPAIRS,
  MAX_SPLIT_DEPTH,
  splitPoint,
  type Repair,
} from './repair';
import { matchSeam, type OverlapCheck, type Pixels, type SeamKind, type SeamResult } from './seam';

// Controller of a scroll capture, run by the extension page. It moves the page agent from the
// top to the bottom of the band in steps that overlap by `overlapRatio`, captures the visible
// tab after each step, checks every seam by pixels and writes the new rows into tiles. The
// agent always gets `finish` (restore) at the end, also after an error or a stop request.
// The report contains geometry, counts and reason codes only.

export const RUNNER_VERSION = 9;

export type AgentPort = <K extends keyof AgentCommands>(
  name: K,
  arg: AgentCommands[K]['arg'],
) => Promise<AgentCommands[K]['result']>;

export type RunnerPorts<B extends { width: number; height: number }> = {
  agent: AgentPort;
  captureVisible: () => Promise<B>;
  crop: (bitmap: B, rect: { x: number; y: number; width: number; height: number }) => Pixels;
  release: (bitmap: B) => void;
  createSurface: (width: number, height: number) => Surface;
  persistTile?: (index: number, blob: Blob) => Promise<string>;
  now: () => number;
  shouldStop: () => boolean;
  onProgress?: (progress: Progress) => void;
  heapUsedBytes?: () => number | null;
};

export type Progress = {
  phase: 'preparing' | 'top' | 'capturing' | 'finishing';
  frames: number;
  scrollTop: number;
  maxTop: number;
};

export type RunnerOptions = {
  fingerprint?: string;
  regionToken?: string;
  settings: CaptureSettings;
  overlapRatio: number;
  maxRetakes: number;
  captureIntervalMs: number;
  timeLimitMs: number;
  maxFrames: number;
};

export const DEFAULT_RUNNER_OPTIONS: Omit<
  RunnerOptions,
  'fingerprint' | 'regionToken' | 'captureIntervalMs'
> = {
  settings: { quietMs: 250, maxSettleMs: 2500, topQuietMs: 2000, topMaxMs: 20_000 },
  overlapRatio: 0.2,
  maxRetakes: 2,
  timeLimitMs: 20 * 60_000,
  maxFrames: 3000,
};

type SeamEntry = {
  frame: number;
  kind: SeamKind;
  deltaPx: number;
  offsetPx: number;
  score: number | null;
  /** Middle-strip result when the whole overlap was checked, and whether that check decided it. */
  stripKind: OverlapCheck['stripKind'] | null;
  overlapCheck: OverlapCheck | null;
  overlapResolved: boolean | null;
  /** Scroll height change since the previous frame (CSS px). */
  heightDeltaPx: number;
};

export type CaptureOutcome = { verdict: Verdict; tiles: Tile[]; report: Record<string, unknown> };

/**
 * Largest distance (CSS px, exclusive) between the scroll position and scrollHeight - clientHeight
 * that still counts as the end. Both values are rounded to whole CSS px while the scroller stops
 * on device pixels, so at a device pixel ratio of 1.5 the end can lie 0.67px before that value.
 */
export const END_TOLERANCE_PX = 1;

const isQuotaError = (error: unknown) =>
  error instanceof Error && /MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/.test(error.message);

export async function runScrollCapture<B extends { width: number; height: number }>(
  ports: RunnerPorts<B>,
  options: RunnerOptions,
): Promise<CaptureOutcome> {
  const { agent, now } = ports;
  const startedAt = now();
  const progress = (p: Progress) => ports.onProgress?.(p);
  progress({ phase: 'preparing', frames: 0, scrollTop: 0, maxTop: 0 });
  const prep = await agent(
    'prepare',
    options.regionToken
      ? { regionToken: options.regionToken }
      : options.fingerprint
        ? { fingerprint: options.fingerprint }
        : {},
  );
  if (!prep.ok) {
    const verdict: Verdict = { status: 'failed', reasons: [prep.reason] };
    return {
      verdict,
      tiles: [],
      report: {
        runnerVersion: RUNNER_VERSION,
        status: verdict.status,
        reasons: verdict.reasons,
        stage: 'prepare',
        scrolled: false,
      },
    };
  }

  const band = prep.band;
  const bandCssHeight = band.bottom - band.top;
  const stepCss = Math.max(1, Math.floor(bandCssHeight * (1 - options.overlapRatio)));
  const steps: StepRecord[] = [];
  const seams: SeamEntry[] = [];
  const verifyReasons: Record<string, number> = {};
  let stopReason: string | null = null;
  let top: Extract<AgentCommands['start']['result'], { ok: true }> | null = null;
  let bottomInfo: Extract<AgentCommands['bottom']['result'], { ok: true }> | null = null;
  let reachedBottom = false;
  let scale = 0;
  let crop = { x: 0, y: 0, width: 0, height: 0 };
  let writer: TileWriter | null = null;
  type Position = { frame: Pixels; scrollTop: number };
  let prev: Position | null = null;

  // Local repairs (see repair.ts). Frames taken while the page is contracted are held out of the
  // tiles until it is clear whether the page grows back, which needs a second look at them.
  type Held = { frame: Pixels; from: number; to: number };
  const held: Held[] = [];
  let checkpoint: {
    anchor: Position;
    height: number;
    start: number;
    pointerFrames: number;
    scrollTops: number[];
  } | null = null;
  let replay: { height: number; targets: number[]; start: number; repair: Repair } | null = null;
  const replayedAnchors = new Set<number>();
  // End points of the intervals being retaken in smaller steps, innermost last.
  const splitEnds: number[] = [];
  let splitChain: { repairs: Repair[]; clean: boolean } | null = null;
  let peakHeldFrames = 0;
  const repairs: Repair[] = [];
  const flushHeld = async () => {
    checkpoint = null;
    for (const part of held) await writer!.append(part.frame, part.from, part.to);
    held.length = 0;
  };
  let lastCaptureAt = Number.NEGATIVE_INFINITY;
  let retakes = 0;
  let displacedSteps = 0;
  const displacementSamples: {
    frame: number;
    requested: number;
    immediate: number;
    actual: number;
    guarded: boolean;
  }[] = [];
  let pointerFrames = 0;
  let heapMax = 0;
  let firstTop: number | null = null;
  let lastTop = 0;
  let lastMaxTop = prep.scroll.maxTop;
  let lastHeight = prep.scroll.height;
  let heightChangedDuringWalk = false;
  let walkStartHeight: number | null = null;
  let bottomHeightDeltaPx = 0;
  let restoration: Extract<AgentCommands['finish']['result'], { ok: true }> | null = null;

  const capture = async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        const bitmap = await ports.captureVisible();
        lastCaptureAt = now();
        return bitmap;
      } catch (error) {
        if (!isQuotaError(error)) {
          if (
            error instanceof Error &&
            ['target_changed', 'target_not_active'].includes(error.message)
          )
            throw error;
          throw new StopRun('capture_visible_failed');
        }
        if (attempt >= 2) throw new StopRun('capture_quota_exhausted');
        // The page waits: timers of the extension page are throttled while it is hidden.
        await agent('wait', { ms: options.captureIntervalMs });
      }
    }
  };

  try {
    progress({ phase: 'top', frames: 0, scrollTop: 0, maxTop: lastMaxTop });
    const started = await agent('start', options.settings);
    if (!started.ok) throw new StopRun(started.reason);
    top = started;
    lastMaxTop = started.maxTop;
    lastHeight = started.scrollHeight;
    walkStartHeight = started.scrollHeight;
    if (!started.reachedTop || !started.settled) {
      throw new StopRun(started.reason ?? 'top_preflight_failed');
    }
    let target = 0;
    while (true) {
      if (ports.shouldStop()) throw new StopRun('aborted_by_user');
      if (now() - startedAt > options.timeLimitMs) throw new StopRun('time_limit');
      if (steps.length >= options.maxFrames) throw new StopRun('frame_limit');
      let bitmap: B;
      let stepResult: Extract<AgentCommands['step']['result'], { ok: true }>;
      let verified: AgentCommands['verify']['result'];
      for (let attempt = 0; ; attempt++) {
        const minDelayMs = Math.max(0, lastCaptureAt + options.captureIntervalMs - now());
        const moved = await agent('step', { top: target, minDelayMs, ...options.settings });
        if (!moved.ok) throw new StopRun(moved.reason);
        if (moved.displacement) {
          displacedSteps++;
          if (displacementSamples.length < 20)
            displacementSamples.push({ frame: steps.length, ...moved.displacement });
          if (attempt >= options.maxRetakes) {
            if (!replay || !prev) throw new StopRun('scroll_position_unstable');
            // The retake of a held interval met a page that keeps moving its own scroll
            // position. The retake is given up and the walk goes on from the last stored frame,
            // as it would have without the retake.
            replay.repair.outcome = 'abandoned';
            replay = null;
            target = prev.scrollTop + stepCss;
            attempt = -1;
          }
          continue;
        }
        if (!steps.length && (moved.scrollTop > 0.5 || !moved.settled || !moved.bandIntact)) {
          throw new StopRun(
            moved.scrollTop > 0.5 ? 'first_frame_not_at_top' : 'first_frame_not_stable',
          );
        }
        stepResult = moved;
        bitmap = await capture();
        try {
          verified = await agent('verify', {});
        } catch (error) {
          ports.release(bitmap);
          throw error;
        }
        if (!('reason' in verified) && verified.reasons.includes('aborted_by_user')) {
          ports.release(bitmap);
          throw new StopRun('aborted_by_user');
        }
        if ('reason' in verified) {
          ports.release(bitmap);
          throw new StopRun(verified.reason);
        }
        const good = verified.ok && moved.bandIntact;
        if (good) break;
        if (attempt >= options.maxRetakes) {
          if (!steps.length) {
            ports.release(bitmap);
            throw new StopRun('first_frame_unverified');
          }
          break;
        }
        for (const r of verified.reasons) verifyReasons[r] = (verifyReasons[r] ?? 0) + 1;
        if (!moved.bandIntact)
          verifyReasons.band_not_intact = (verifyReasons.band_not_intact ?? 0) + 1;
        ports.release(bitmap);
        retakes += 1;
      }
      if (scale === 0) {
        // Image pixels per CSS pixel, measured from the capture itself.
        scale = bitmap.width / prep.viewport.width;
        const y0 = Math.round(band.top * scale);
        const x0 = Math.round(band.left * scale);
        crop = {
          x: x0,
          y: y0,
          width: Math.min(bitmap.width, Math.round(band.right * scale)) - x0,
          height: Math.min(bitmap.height, Math.round(band.bottom * scale)) - y0,
        };
        writer = new TileWriter(crop.width, ports.createSurface, undefined, ports.persistTile);
      }
      let frame: Pixels;
      try {
        if (
          crop.width <= 0 ||
          crop.height <= 0 ||
          crop.x + crop.width > bitmap.width ||
          crop.y + crop.height > bitmap.height ||
          Math.abs(bitmap.height / prep.viewport.height - scale) > 2 / prep.viewport.height ||
          Math.abs(bitmap.width / prep.viewport.width - scale) > 0.001
        ) {
          throw new StopRun('viewport_scale_changed');
        }
        frame = ports.crop(bitmap, crop);
      } finally {
        ports.release(bitmap);
      }
      let seam: SeamResult | null = null;
      if (prev) {
        const delta = Math.round((stepResult.scrollTop - prev.scrollTop) * scale);
        seam = matchSeam(prev.frame, frame, delta);
        const stable = verified.ok && stepResult.settled && stepResult.bandIntact;
        const heightDelta = stepResult.scrollHeight - lastHeight;
        const anchorKey = (position: Position) => Math.round(position.scrollTop * scale);

        if (replay) {
          // The interval is taken again at the height the page had before it contracted. Each
          // frame must agree with the previous one at the measured offset; otherwise the retake
          // is dropped and this frame is judged like any other.
          const index = steps.length - replay.start;
          const atTarget = Math.abs(stepResult.scrollTop - replay.targets[index]!) * scale < 0.5;
          if (
            !stable ||
            stepResult.scrollHeight !== replay.height ||
            !atTarget ||
            seam.kind !== 'exact'
          ) {
            replay.repair.outcome = 'abandoned';
            replay = null;
          } else if (index === replay.targets.length - 1) {
            replay.repair.outcome = 'verified';
            replay = null;
          }
        }
        if (!replay) {
          if (
            options.regionToken &&
            !checkpoint &&
            splitEnds.length < MAX_SPLIT_DEPTH &&
            repairs.length < MAX_REPAIRS &&
            isSplittable(seam, delta, stable, heightDelta)
          ) {
            // The frame is dropped. The interval is taken again in two smaller steps, which
            // share more rows, and each of them is judged on its own.
            const repair: Repair = {
              kind: 'split',
              frame: steps.length,
              start: steps.length,
              deltaPx: delta,
              outcome: 'open',
            };
            repairs.push(repair);
            splitChain ??= { repairs: [], clean: true };
            splitChain.repairs.push(repair);
            splitEnds.push(stepResult.scrollTop);
            target = splitPoint(prev.scrollTop, stepResult.scrollTop);
            retakes++;
            continue;
          }
          if (
            checkpoint &&
            repairs.length < MAX_REPAIRS &&
            isRestoredByGrowth({
              heldHeight: checkpoint.height,
              scrollHeight: stepResult.scrollHeight,
              heightDelta,
              scale,
              delta,
              seam,
              stable,
            })
          ) {
            // The page has its old height again and moved the content by the rows it grew. The
            // output must not contain frames of the contracted page, whose positions differ by
            // that amount, so the held interval is taken again from its first frame.
            const start = checkpoint.start;
            const repair: Repair = {
              kind: 'height',
              frame: steps.length,
              start,
              deltaPx: delta - seam.offset,
              outcome: 'open',
            };
            repairs.push(repair);
            replayedAnchors.add(anchorKey(checkpoint.anchor));
            replay = {
              height: checkpoint.height,
              start,
              repair,
              targets: [...checkpoint.scrollTops, stepResult.scrollTop],
            };
            prev = checkpoint.anchor;
            lastHeight = checkpoint.height;
            lastTop = prev.scrollTop;
            pointerFrames = checkpoint.pointerFrames;
            steps.length = start;
            seams.length = start - 1;
            held.length = 0;
            checkpoint = null;
            target = replay.targets[0]!;
            retakes += replay.targets.length;
            continue;
          }
          if (
            checkpoint &&
            (heightDelta !== 0 ||
              !stable ||
              seam.kind !== 'exact' ||
              held.length >= MAX_HELD_FRAMES)
          ) {
            await flushHeld();
          }
          if (
            options.regionToken &&
            !checkpoint &&
            repairs.length < MAX_REPAIRS &&
            frame.data.byteLength <= MAX_HELD_FRAME_BYTES &&
            !replayedAnchors.has(anchorKey(prev)) &&
            isHoldableContraction({ heightDelta, scale, seam, stable })
          ) {
            checkpoint = {
              anchor: prev,
              height: lastHeight,
              start: steps.length,
              pointerFrames,
              scrollTops: [],
            };
          }
        }
        if (splitChain && seam.kind !== 'exact') splitChain.clean = false;
        seams.push({
          frame: steps.length,
          kind: seam.kind,
          deltaPx: delta,
          offsetPx: seam.offset,
          score: seam.score === null ? null : Math.round(seam.score * 100) / 100,
          stripKind: seam.overlapCheck?.stripKind ?? null,
          overlapCheck: seam.overlapCheck ?? null,
          overlapResolved: seam.overlapCheck?.resolved ?? null,
          heightDeltaPx: stepResult.scrollHeight - lastHeight,
        });
      }
      const { from, to } = planAppend(seam, frame.height);
      if (checkpoint) {
        held.push({ frame, from, to });
        checkpoint.scrollTops.push(stepResult.scrollTop);
        peakHeldFrames = Math.max(peakHeldFrames, held.length);
      } else await writer!.append(frame, from, to);
      const changes = stepResult.changesSincePrevious;
      steps.push({
        seam: seam ? seam.kind : 'first',
        verifiedCorrection: seam?.overlapCheck?.pixelExact === true,
        verified: verified.ok,
        settled: stepResult.settled,
        bandIntact: stepResult.bandIntact,
        quietSincePrevious: !changes || (changes.all === 0 && changes.heightDeltaPx === 0),
      });
      if (stepResult.pointerOverContent) pointerFrames += 1;
      heapMax = Math.max(heapMax, ports.heapUsedBytes?.() ?? 0);
      firstTop ??= stepResult.scrollTop;
      lastTop = stepResult.scrollTop;
      lastMaxTop = stepResult.maxTop;
      heightChangedDuringWalk ||= lastHeight !== stepResult.scrollHeight;
      lastHeight = stepResult.scrollHeight;
      progress({
        phase: 'capturing',
        frames: steps.length,
        scrollTop: stepResult.scrollTop,
        maxTop: stepResult.maxTop,
      });
      if (writer!.storageFailed) throw new StopRun('tile_storage_failed');
      const advanced = !prev || stepResult.scrollTop > prev.scrollTop + 0.5;
      prev = { frame, scrollTop: stepResult.scrollTop };
      if (replay) {
        target = replay.targets[steps.length - replay.start]!;
        continue;
      }
      while (splitEnds.length && stepResult.scrollTop >= splitEnds.at(-1)! - 0.5 / scale)
        splitEnds.pop();
      if (splitEnds.length) {
        if (!advanced) throw new StopRun('scroll_stalled');
        target = splitEnds.at(-1)!;
        continue;
      }
      if (splitChain) {
        for (const r of splitChain.repairs) r.outcome = splitChain.clean ? 'verified' : 'abandoned';
        splitChain = null;
      }
      if (stepResult.scrollTop > stepResult.maxTop - END_TOLERANCE_PX) {
        const end = await agent('bottom', options.settings);
        if (!end.ok) throw new StopRun(end.reason);
        lastMaxTop = end.maxTop;
        heightChangedDuringWalk ||= lastHeight !== end.scrollHeight;
        bottomHeightDeltaPx += end.scrollHeight - lastHeight;
        lastHeight = end.scrollHeight;
        if (end.maxTop < stepResult.scrollTop + END_TOLERANCE_PX) {
          bottomInfo = end;
          reachedBottom =
            end.settled &&
            !end.changedSinceCapture &&
            Math.abs(end.scrollTop - stepResult.scrollTop) <= 0.5;
          if (!reachedBottom) stopReason = 'bottom_changed_after_capture';
          break;
        }
      } else if (!advanced) {
        throw new StopRun('scroll_stalled');
      }
      target = stepResult.scrollTop + stepCss;
    }
  } catch (error) {
    const known = [
      'target_changed',
      'target_not_active',
      'agent_unavailable',
      'canvas_unavailable',
    ];
    stopReason =
      error instanceof StopRun || (error instanceof Error && known.includes(error.message))
        ? error instanceof StopRun
          ? error.reason
          : error.message
        : 'controller_error';
  } finally {
    progress({ phase: 'finishing', frames: steps.length, scrollTop: lastTop, maxTop: lastMaxTop });
    try {
      const finished = await agent('finish', {});
      restoration = finished.ok ? finished : null;
    } catch {
      restoration = null;
    }
  }

  prev = null;
  await flushHeld();
  for (const repair of repairs) if (repair.outcome === 'open') repair.outcome = 'abandoned';
  const tiles = writer ? await writer.finish() : [];
  const storageFailed = writer?.storageFailed ?? false;
  if (storageFailed) stopReason ??= 'tile_storage_failed';
  const expectedRows =
    firstTop === null ? null : crop.height + Math.round((lastTop - firstTop) * scale);
  const correctedCoverageMatches = writer !== null && writer.rows === expectedRows;
  const verdict = evaluateCompleteness({
    stopReason,
    top: top && { reachedTop: top.reachedTop, settled: top.settled, hiddenAtTop: top.hiddenAtTop },
    reachedBottom,
    hiddenAtBottom: bottomInfo ? bottomInfo.hiddenAtBottom : null,
    steps,
    tileErrors: tiles.filter((t) => t.error).length - Number(storageFailed),
    correctedCoverageMatches,
  });
  if (!steps.length && top) {
    if (!top.reachedTop) verdict.reasons.push('top_not_reached');
    if (!top.settled) verdict.reasons.push('top_not_settled');
  }
  if (
    repairs.some((r) => r.outcome === 'verified') &&
    !correctedCoverageMatches &&
    !steps.some((step) => step.seam === 'corrected')
  ) {
    verdict.status = 'incomplete';
    verdict.reasons.push('repair_coverage_mismatch');
  }
  if (steps.length && !restoration?.restoration?.restored) {
    verdict.status = 'incomplete';
    verdict.reasons.push('restore_unconfirmed');
  }
  if (steps.length && prep.regionClipped) {
    verdict.status = 'incomplete';
    verdict.reasons.push('selected_region_clipped');
  }
  if (steps.length && (firstTop ?? 0) > 0.5) {
    verdict.status = 'incomplete';
    verdict.reasons.push('first_frame_not_at_top');
  }
  if (storageFailed) {
    verdict.status = tiles.some((tile) => !tile.error) ? 'incomplete' : 'failed';
    if (!verdict.reasons.includes('tile_storage_failed'))
      verdict.reasons.push('tile_storage_failed');
  }
  const count = (kind: SeamKind) => seams.filter((s) => s.kind === kind).length;
  const checked = (strip: OverlapCheck['stripKind']) => seams.filter((s) => s.stripKind === strip);
  const grown = seams.filter((s) => s.heightDeltaPx !== 0);
  const frameBytes = crop.width * crop.height * 4;
  const tileBytes = writer ? writer.width * writer.tileHeight * 4 : 0;
  const coveredFrom = firstTop === null ? null : firstTop + prep.bandOffset;
  const coveredTo = lastTop + prep.bandOffset + bandCssHeight;
  const round1 = (n: number) => Math.round(n * 10) / 10;
  return {
    verdict,
    tiles,
    report: {
      runnerVersion: RUNNER_VERSION,
      status: verdict.status,
      reasons: verdict.reasons,
      stopReason,
      elapsedSec: Math.round((now() - startedAt) / 100) / 10,
      devicePixelRatio: prep.devicePixelRatio,
      scale: round1(scale * 100) / 100,
      viewport: prep.viewport,
      band: { ...band, height: round1(bandCssHeight), devicePx: crop },
      bandOffset: prep.bandOffset,
      overlapRatio: options.overlapRatio,
      stepCssPx: stepCss,
      top: top && {
        reachedTop: top.reachedTop,
        reachedTopOnce: top.reachedTopOnce,
        reason: top.reason,
        attempts: top.attempts,
        strategy: top.strategy ?? null,
        scrollerStatus: top.scrollerStatus ?? null,
        overflowAnchor: top.overflowAnchor ?? null,
        delayedRebound: top.delayedRebound ?? null,
        pollsAtTop: top.pollsAtTop,
        heldMs: top.heldMs ?? null,
        finalScrollTop: top.finalScrollTop,
        settled: top.settled,
        heightChanges: top.heightChanges,
        waitedMs: top.waitedMs,
        hiddenAtTop: top.hiddenAtTop,
        pageScroll: top.pageScroll ?? null,
      },
      coverage: {
        reachedTop: top?.reachedTop ?? false,
        reachedBottom,
        hiddenAtBottom: bottomInfo?.hiddenAtBottom ?? null,
        frames: steps.length,
        retakes,
        repairs,
        scrollHeightStart: prep.scroll.height,
        scrollHeightEnd: lastHeight,
        maxTop: lastMaxTop,
        // Content rows of the scroller that went through the band (CSS px).
        contentFrom: coveredFrom === null ? null : round1(coveredFrom),
        contentTo: coveredFrom === null ? null : round1(coveredTo),
        outputRows: writer?.rows ?? 0,
        expectedRows,
        outputCssPx: scale ? round1((writer?.rows ?? 0) / scale) : 0,
      },
      seams: {
        exact: count('exact'),
        corrected: count('corrected'),
        blank: count('blank'),
        ambiguous: count('ambiguous'),
        mismatch: count('mismatch'),
        gap: count('gap'),
        maxCorrectionPx: seams.reduce((m, s) => Math.max(m, Math.abs(s.offsetPx - s.deltaPx)), 0),
        overlapChecked: {
          ambiguous: checked('ambiguous').length,
          ambiguousResolved: checked('ambiguous').filter((s) => s.overlapResolved).length,
          blank: checked('blank').length,
          blankResolved: checked('blank').filter((s) => s.overlapResolved).length,
          corrected: checked('corrected').length,
          correctedResolved: checked('corrected').filter((s) => s.overlapResolved).length,
        },
        list: seams,
      },
      heightChanges: {
        // Scroll height before the top was sought, when the walk started and at the end (CSS px).
        atPrepare: prep.scroll.height,
        atWalkStart: walkStartHeight,
        atEnd: lastHeight,
        duringTopSeekPx: walkStartHeight === null ? null : walkStartHeight - prep.scroll.height,
        duringWalkPx: walkStartHeight === null ? null : lastHeight - walkStartHeight,
        atBottomCheckPx: bottomHeightDeltaPx,
        framesWithChange: grown.length,
        maxFrameDeltaPx: grown.reduce((m, s) => Math.max(m, Math.abs(s.heightDeltaPx)), 0),
        // Frames whose height changed and whose seam was not confirmed at the measured offset.
        changedFramesWithUnconfirmedSeam: grown.filter((s) => s.kind !== 'exact').length,
      },
      changes: {
        heightChangedDuringWalk,
        displacedSteps,
        displacementSamples,
        framesNotVerified: steps.filter((s) => !s.verified).length,
        framesNotSettled: steps.filter((s) => !s.settled).length,
        framesBandNotIntact: steps.filter((s) => !s.bandIntact).length,
        framesWithPointerOverContent: pointerFrames,
        retakeReasons: verifyReasons,
      },
      floating: bottomInfo?.floating ?? top?.floating ?? null,
      tiles: tiles.map((t) => ({
        index: t.index,
        width: t.width,
        height: t.height,
        bytes: t.bytes ?? t.blob?.size ?? 0,
        error: t.error,
      })),
      memory: {
        frameBytes,
        tileCanvasBytes: tileBytes,
        // Two frames (previous and current) plus one open tile and one tile being encoded.
        estimatedWorkingBufferBytes: frameBytes * (2 + peakHeldFrames) + tileBytes * 2,
        encodedBytes: tiles.reduce((sum, tile) => sum + (tile.bytes ?? tile.blob?.size ?? 0), 0),
        heapUsedBytesMax: heapMax || null,
      },
      restore: restoration?.restoration ?? null,
      floatingRestored: restoration?.floatingRestored ?? null,
      // Page writes of the scroll position over the whole session (top seek, capture, restore).
      pageScroll: restoration?.pageScroll ?? top?.pageScroll ?? null,
    },
  };
}

class StopRun extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}
