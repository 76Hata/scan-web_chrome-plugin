import type { Surface } from '../../src/features/scrollCapture/assembly';
import type { AgentPort, RunnerPorts } from '../../src/features/scrollCapture/runner';
import type { Pixels } from '../../src/features/scrollCapture/seam';

// A scroller whose layout changes while it is captured, modelled in device pixels.
// The numbers follow a real capture: device pixel ratio 1.5, a 631px viewport with the band
// starting 52px from its top (869 device rows), 463 CSS px per step (695 device rows) and 276
// frames over a page of 128,047 CSS px.

export const DPR = 1.5;
export const VIEWPORT = { width: 160, height: 631 };
export const BITMAP = { width: 240, height: 947 };
export const BAND_ROWS = 869;
export const STEP_DEVICE_ROWS = 695;
export const PAGE_CSS_HEIGHT = 128_047;
/** Device rows an element above the viewport adds when it comes back (26 CSS px). */
export const HIDDEN_ROWS = 39;

type Rgb = [number, number, number];

/** A page element that is absent while the page is "contracted" and reappears above the view. */
export type Wobble = {
  /** First step target (device rows) at which the page contracts. */
  shrinkAt: number;
  /** First step target at which the page grows back. */
  growAt: number;
  /** The scroller moves its own scroll position by the added height, as scroll anchoring does. */
  displace: boolean;
  /** Contracts again every time a step reaches `shrinkAt` while the page is whole. */
  recurring?: boolean;
  /** Never grows back. */
  permanent?: boolean;
  /** Height change (CSS px) reported when growing back, when it differs from the real one. */
  reportedGrowCss?: number;
  /** Steps to `shrinkAt` after the page grew back that the scroller moves on its own. */
  stubborn?: number;
};

export type PageOptions = {
  wobbles?: Wobble[];
  /** Frame index whose overlap with the previous frame holds sparse content; null for none. */
  sparseAtFrame?: number | null;
  /** A mark is painted into the overlap of the first capture at this frame index. */
  transientAtFrame?: number | null;
  /** Every row repeats with this period (repeating pattern), 0 for none. */
  period?: number;
  /** CSS px of scroll height that are not part of the first report, as on a lazily grown page. */
  earlyGrowth?: { atFrame: number; css: number }[];
  cssHeight?: number;
};

export const rowSignature = (rgb: Rgb) => (rgb[0] << 16) | (rgb[1] << 8) | rgb[2];

const mix = (n: number) => {
  let h = (n ^ 0x9e3779b9) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
};

const WHITE: Rgb = [255, 255, 255];
const INK: Rgb = [40, 40, 40];

export class SimulatedPage {
  readonly wobbles: (Wobble & { contracted: boolean; usedOnce: boolean })[];
  readonly cssHeight: number;
  readonly maxTopDevice: number;
  private scrollDevice = 0;
  private bias: number;
  private pendingGrowth: { atDevice: number; css: number }[];
  private transientLeft = 1;
  readonly log: { command: string; target?: number }[] = [];
  private readonly sparseFrom: number | null;
  private readonly transientAt: number | null;

  constructor(private readonly options: PageOptions = {}) {
    this.cssHeight = options.cssHeight ?? PAGE_CSS_HEIGHT;
    this.maxTopDevice = Math.round((this.cssHeight - VIEWPORT.height) * DPR);
    this.wobbles = (options.wobbles ?? []).map((w) => ({
      ...w,
      contracted: false,
      usedOnce: false,
    }));
    const growth = options.earlyGrowth ?? [];
    this.bias = growth.reduce((sum, g) => sum + g.css, 0);
    this.pendingGrowth = growth.map((g) => ({
      atDevice: g.atFrame * STEP_DEVICE_ROWS,
      css: g.css,
    }));
    this.sparseFrom =
      options.sparseAtFrame === null || options.sparseAtFrame === undefined
        ? null
        : options.sparseAtFrame * STEP_DEVICE_ROWS;
    this.transientAt =
      options.transientAtFrame === null || options.transientAtFrame === undefined
        ? null
        : options.transientAtFrame * STEP_DEVICE_ROWS;
  }

  /** Content of the whole page in its settled layout (device row `y`, column `x`). */
  paint(y: number, x: number, withTransient = false): Rgb {
    const sparse = this.sparseFrom;
    if (sparse !== null && y >= sparse + 640 && y < sparse + 1250) {
      const r = y - sparse;
      if (r >= 700 && r < 708 && x % 20 < 8 && x < 100) return INK;
      if (withTransient && r >= 840 && r < 860 && x >= 60 && x < 63) return INK;
      if (r >= 690 && r < 900 && x >= 120 && x < 220) {
        if (r >= 835 && r < 845 && x >= 130 && x < 200 && (x * 7 + r) % 5 < 2) return INK;
        return x === 120 || x === 219 ? [200, 200, 200] : [244, 244, 244];
      }
      return WHITE;
    }
    const period = this.options.period ?? 0;
    const row = period > 0 ? y % period : y;
    const seed = mix(row);
    const v = (seed + x * 37) & 255;
    return [v, (v * 3) & 255, (v * 7 + (seed >>> 8)) & 255];
  }

  /** Rows the scroller shows after its current layout: contracted elements hide `HIDDEN_ROWS`. */
  private shifted(y: number) {
    let shift = 0;
    for (const w of this.wobbles) if (w.contracted && y >= w.shrinkAt + 2000) shift += HIDDEN_ROWS;
    return shift;
  }

  /** What the page shows at device row `y` in the current layout. */
  seen(y: number, x: number, withTransient = false) {
    return this.paint(y + this.shifted(y), x, withTransient);
  }

  /** Rows of the settled layout, for comparing the assembled output. */
  settledSignature(y: number) {
    return rowSignature(this.paint(y, 10));
  }

  get scrollHeightCss() {
    const contracted = this.wobbles.filter((w) => w.contracted).length;
    return this.cssHeight - this.bias - contracted * (HIDDEN_ROWS / DPR);
  }

  get maxTopCss() {
    return this.scrollHeightCss - VIEWPORT.height;
  }

  get scrollTopCss() {
    return this.scrollDevice / DPR;
  }

  capture(): { width: number; height: number; pixels: Pixels } {
    const data = new Uint8ClampedArray(BITMAP.width * BAND_ROWS * 4);
    const withTransient =
      this.transientAt !== null && this.transientLeft > 0 && this.scrollDevice === this.transientAt;
    if (withTransient) this.transientLeft--;
    for (let r = 0; r < BAND_ROWS; r++) {
      const y = this.scrollDevice + r;
      for (let x = 0; x < BITMAP.width; x++) {
        const [red, green, blue] = this.seen(y, x, withTransient);
        data.set([red, green, blue, 255], (r * BITMAP.width + x) * 4);
      }
    }
    return {
      width: BITMAP.width,
      height: BITMAP.height,
      pixels: { width: BITMAP.width, height: BAND_ROWS, data },
    };
  }

  private step(top: number) {
    const requestedDevice = Math.min(
      this.maxTopDevice,
      Math.max(0, Math.floor(top * DPR + 0.5 + 1e-6)),
    );
    let displacement: { requested: number; immediate: number; actual: number } | null = null;
    for (const g of this.pendingGrowth.filter((p) => requestedDevice >= p.atDevice)) {
      this.bias -= g.css;
      this.pendingGrowth = this.pendingGrowth.filter((p) => p !== g);
    }
    for (const w of this.wobbles) {
      const inside = requestedDevice >= w.shrinkAt && requestedDevice < w.growAt;
      if (!w.contracted && inside && (w.recurring || !w.usedOnce)) {
        w.contracted = true;
        w.usedOnce = true;
      } else if (w.contracted && requestedDevice >= w.growAt && !w.permanent) {
        w.contracted = false;
        // A growth that differs from the content shift stays in the reported height.
        if (w.reportedGrowCss !== undefined) this.bias -= w.reportedGrowCss - HIDDEN_ROWS / DPR;
        if (w.displace)
          displacement = {
            requested: requestedDevice / DPR,
            immediate: requestedDevice / DPR,
            actual: (requestedDevice + HIDDEN_ROWS) / DPR,
          };
      }
    }
    for (const w of this.wobbles) {
      if (w.usedOnce && !w.contracted && requestedDevice === w.shrinkAt && (w.stubborn ?? 0) > 0) {
        w.stubborn = (w.stubborn ?? 0) - 1;
        displacement = {
          requested: requestedDevice / DPR,
          immediate: requestedDevice / DPR,
          actual: (requestedDevice + HIDDEN_ROWS) / DPR,
        };
      }
    }
    this.scrollDevice = Math.min(
      Math.round(this.maxTopCss * DPR),
      displacement ? Math.round(displacement.actual * DPR) : requestedDevice,
    );
    const reported = this.scrollHeightCss;
    return {
      ok: true as const,
      ...(displacement ? { displacement: { ...displacement, guarded: false } } : {}),
      scrollTop: this.scrollTopCss,
      scrollHeight: reported,
      maxTop: reported - VIEWPORT.height,
      settled: true,
      bandIntact: true,
      pointerOverContent: false,
      changesSincePrevious: null,
    };
  }

  agent(): AgentPort {
    const run = async (command: string, arg: { top?: number }) => {
      this.log.push({ command, ...(arg.top === undefined ? {} : { target: arg.top }) });
      if (command === 'prepare')
        return {
          ok: true,
          band: { top: 52, left: 0, right: VIEWPORT.width, bottom: VIEWPORT.height },
          viewport: VIEWPORT,
          bandOffset: 52,
          devicePixelRatio: DPR,
          scroll: {
            top: 172,
            height: this.cssHeight,
            maxTop: this.cssHeight - VIEWPORT.height,
          },
        };
      if (command === 'start') {
        this.scrollDevice = 0;
        return {
          ok: true,
          reachedTop: true,
          settled: true,
          hiddenAtTop: 0,
          scrollHeight: this.scrollHeightCss,
          maxTop: this.maxTopCss,
          attempts: [],
        };
      }
      if (command === 'step') return this.step(arg.top ?? 0);
      if (command === 'verify') return { ok: true, reasons: [], heightDeltaPx: 0 };
      if (command === 'bottom')
        return {
          ok: true,
          settled: true,
          scrollTop: this.scrollTopCss,
          scrollHeight: this.scrollHeightCss,
          maxTop: this.maxTopCss,
          changedSinceCapture: false,
          hiddenAtBottom: 0,
        };
      if (command === 'wait') return { ok: true };
      if (command === 'finish')
        return {
          ok: true,
          restoration: { restored: true, errorPx: 0, method: 'anchor' },
          floatingRestored: 0,
        };
      throw new Error(`unexpected command ${command}`);
    };
    return run as unknown as AgentPort;
  }

  /** Ports for `runScrollCapture`; `rows` receives one signature per output row, in order. */
  ports(rows: number[]): RunnerPorts<{ width: number; height: number; pixels: Pixels }> {
    return {
      agent: this.agent(),
      captureVisible: async () => this.capture(),
      crop: (bitmap) => bitmap.pixels,
      release: () => {},
      createSurface: (): Surface => ({
        put(frame, source, count) {
          for (let row = source; row < source + count; row++) {
            const p = (row * frame.width + 10) * 4;
            rows.push(rowSignature([frame.data[p]!, frame.data[p + 1]!, frame.data[p + 2]!]));
          }
        },
        encode: async () => new Blob(['png']),
        release() {},
      }),
      now: () => 0,
      shouldStop: () => false,
    };
  }
}

/** The three contractions of the real capture: frames 100/104, 146/150 and 169/173. */
export const REAL_WOBBLES: Wobble[] = [
  { shrinkAt: 100 * STEP_DEVICE_ROWS, growAt: 104 * STEP_DEVICE_ROWS, displace: true },
  { shrinkAt: 146 * STEP_DEVICE_ROWS, growAt: 150 * STEP_DEVICE_ROWS, displace: false },
  { shrinkAt: 169 * STEP_DEVICE_ROWS, growAt: 173 * STEP_DEVICE_ROWS, displace: true },
];

export const REAL_OPTIONS: PageOptions = {
  wobbles: REAL_WOBBLES,
  sparseAtFrame: 70,
  transientAtFrame: 71,
  earlyGrowth: [
    { atFrame: 3, css: 2028 },
    { atFrame: 9, css: 786 },
  ],
};
