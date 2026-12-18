import { describe, expect, it } from 'vitest';
import {
  BREAK_KEEP_ROWS,
  BREAK_MIN_GAP_ROWS,
  BREAK_SEARCH_RATIO,
  blankRows,
  breakWindow,
  chooseBreak,
  planPageRows,
  type BreakWindow,
} from '../src/features/capture/pageBreaks';

type Rgb = readonly [number, number, number];
const WHITE: Rgb = [255, 255, 255];
const CREAM: Rgb = [253, 246, 227];
const DARK: Rgb = [33, 33, 33];
const INK: Rgb = [13, 13, 13];
const LIGHT_INK: Rgb = [236, 236, 236];

/**
 * RGBA rows of a synthetic page: `ink(row)` lists the columns drawn in the text colour, every
 * other pixel is the background. `scrollbar` paints the last columns in a fixed colour on every
 * row, as a scrollbar track or a side panel does.
 */
function page(
  width: number,
  rows: number,
  background: Rgb,
  text: Rgb,
  ink: (row: number) => readonly number[],
  scrollbar = 0,
): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(width * rows * 4);
  for (let y = 0; y < rows; y += 1) {
    const marked = new Set(ink(y));
    for (let x = 0; x < width; x += 1) {
      const colour =
        x >= width - scrollbar ? ([200, 200, 200] as Rgb) : marked.has(x) ? text : background;
      const i = (y * width + x) * 4;
      pixels[i] = colour[0];
      pixels[i + 1] = colour[1];
      pixels[i + 2] = colour[2];
      pixels[i + 3] = 255;
    }
  }
  return pixels;
}

/** Columns a text row draws: they change from row to row, as glyph strokes do. */
function glyphs(row: number, width = 40) {
  const drawn: number[] = [];
  for (let x = 2; x < width - 6; x += 1) if ((x * 7 + row * 13) % 11 < 3) drawn.push(x);
  return drawn;
}

/** Text lines `lineRows` tall separated by `gapRows` blank rows, starting with a line at row 0. */
function lines(lineRows: number, gapRows: number) {
  return (row: number) => (row % (lineRows + gapRows) < lineRows ? glyphs(row) : []);
}

const width64 = 64;

/**
 * RGBA rows of a white page with a dark code block over columns 4 to `width` - 5 from row 0 to
 * `blockEnd`. `code(row)` lists the glyph columns of the code inside the block (light ink) and
 * `text(row)` those of the text below it (dark ink); both are shifted 8 columns right, inside
 * the block's padding.
 */
function codeBlockPage(
  width: number,
  rows: number,
  blockEnd: number,
  code: (row: number) => readonly number[],
  text: (row: number) => readonly number[],
): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(width * rows * 4);
  for (let y = 0; y < rows; y += 1) {
    const inBlock = y < blockEnd;
    const marked = new Set((inBlock ? code(y) : text(y)).map((x) => x + 8));
    for (let x = 0; x < width; x += 1) {
      const block = inBlock && x >= 4 && x < width - 4;
      const colour = marked.has(x) ? (block ? LIGHT_INK : INK) : block ? INK : WHITE;
      pixels.set([...colour, 255], (y * width + x) * 4);
    }
  }
  return pixels;
}

/** Rows of a whole page and a reader for break windows, as the PDF paths read them. */
function pageReader(width: number, total: number, pixels: Uint8ClampedArray) {
  const reads: BreakWindow[] = [];
  const read = (window: BreakWindow) => {
    reads.push(window);
    return pixels.slice(window.top * width * 4, (window.top + window.rows) * width * 4);
  };
  return { read, reads, width, total };
}

/** Independent check for the tests: every pixel of the row has the colour of its first pixel. */
function isBlankRow(pixels: Uint8ClampedArray, width: number, row: number) {
  const base = row * width * 4;
  for (let i = base; i < base + width * 4; i += 4) {
    for (let c = 0; c < 3; c += 1)
      if (Math.abs(pixels[i + c]! - pixels[base + c]!) > 16) return false;
  }
  return true;
}

describe('breakWindow', () => {
  it('needs no window when the remaining rows fit on the page', () => {
    expect(breakWindow(0, 1000, 1000)).toBeNull();
    expect(breakWindow(500, 1000, 1499)).toBeNull();
  });

  it('reads the search range above the fixed break and a few rows below it', () => {
    const window = breakWindow(1000, 1000, 5000)!;
    const search = Math.floor(1000 * BREAK_SEARCH_RATIO);
    expect(window).toEqual({
      top: 2000 - search,
      rows: search + BREAK_MIN_GAP_ROWS,
      fixed: 2000,
    });
  });

  it('stays inside the page and the image for short pages and the last rows', () => {
    expect(breakWindow(0, 4, 100)).toEqual({ top: 1, rows: 3 + BREAK_MIN_GAP_ROWS, fixed: 4 });
    expect(breakWindow(0, 1000, 1001)).toEqual({ top: 800, rows: 201, fixed: 1000 });
  });
});

describe('blankRows', () => {
  it.each([
    ['white', WHITE, INK],
    ['coloured', CREAM, INK],
    ['dark', DARK, LIGHT_INK],
  ] as const)('%s background: rows without text are blank, text rows are not', (_, bg, fg) => {
    const pixels = page(64, 6, bg, fg, (row) => (row === 2 || row === 3 ? [5, 30] : []));
    expect(blankRows(pixels, 64, 6)).toEqual([true, true, false, false, true, true]);
  });

  it('finds a single text pixel and a faint one above the tolerance', () => {
    const pixels = page(64, 3, WHITE, INK, (row) => (row === 1 ? [63] : []));
    expect(blankRows(pixels, 64, 3)).toEqual([true, false, true]);
    const faint = page(64, 3, WHITE, [230, 230, 230], (row) => (row === 0 ? [10] : []));
    expect(blankRows(faint, 64, 3)).toEqual([false, true, true]);
  });

  it('takes the colour of most single-colour rows for the background', () => {
    // A horizontal stroke (rows 4-6) that fills every changing column is one colour too,
    // but it is not the background.
    const pixels = page(64, 12, WHITE, INK, (row) =>
      row >= 4 && row <= 6
        ? Array.from({ length: 20 }, (_, i) => 10 + i)
        : row === 9
          ? glyphs(9).filter((x) => x >= 10 && x < 30)
          : [],
    );
    expect(blankRows(pixels, 64, 12)).toEqual([
      true,
      true,
      true,
      true,
      false,
      false,
      false,
      true,
      true,
      false,
      true,
      true,
    ]);
  });

  it('leaves out columns that keep one colour over the window', () => {
    const pixels = page(64, 6, WHITE, INK, (row) => (row === 3 ? [8] : []), 6);
    expect(blankRows(pixels, 64, 6)).toEqual([true, true, true, false, true, true]);
  });

  it('does not take a row with a colour gradient for blank', () => {
    const pixels = new Uint8ClampedArray(64 * 4);
    for (let x = 0; x < 64; x += 1) pixels.set([x * 4, 100, 100, 255], x * 4);
    const two = new Uint8ClampedArray(64 * 8);
    two.set(pixels, 0);
    two.set(
      pixels.map((v, i) => (i % 4 === 0 ? 255 - v : v)),
      64 * 4,
    );
    expect(blankRows(two, 64, 2)).toEqual([false, false]);
  });
});

describe('chooseBreak', () => {
  const width = 48;

  it('moves the break up into the gap between text lines (the reported split)', () => {
    // Lines of 20 rows with 10-row gaps: the fixed break at 1000 falls inside a line.
    const pixels = page(width, 1200, WHITE, INK, lines(20, 10));
    const window = breakWindow(0, 1000, 1200)!;
    const local = pixels.slice(window.top * width * 4, (window.top + window.rows) * width * 4);
    expect(isBlankRow(pixels, width, 999)).toBe(false);
    const cut = chooseBreak(local, width, window);
    // The gap above the line that holds row 1000 is rows 980-989.
    expect(cut).toBe(990 - Math.min(Math.ceil(10 / 2), BREAK_KEEP_ROWS));
    expect(isBlankRow(pixels, width, cut - 1)).toBe(true);
    expect(isBlankRow(pixels, width, cut)).toBe(true);
  });

  it.each([
    ['coloured', CREAM, INK],
    ['dark', DARK, LIGHT_INK],
  ] as const)('finds the gap on a %s background', (_, bg, fg) => {
    const pixels = page(width, 1200, bg, fg, lines(20, 10));
    const window = breakWindow(0, 1000, 1200)!;
    const cut = chooseBreak(
      pixels.slice(window.top * width * 4, (window.top + window.rows) * width * 4),
      width,
      window,
    );
    expect(cut).toBe(985);
  });

  it('finds the gap when a scrollbar runs down the right edge', () => {
    const pixels = page(width, 1200, WHITE, INK, lines(20, 10), 4);
    const window = breakWindow(0, 1000, 1200)!;
    const cut = chooseBreak(
      pixels.slice(window.top * width * 4, (window.top + window.rows) * width * 4),
      width,
      window,
    );
    expect(cut).toBe(985);
  });

  it('keeps the fixed break when it already lies inside a gap', () => {
    // Line rows 970-994, gap 995-1004: rows 999 and 1000 are both blank.
    const pixels = page(width, 1200, WHITE, INK, (row) =>
      (((row - 995) % 35) + 35) % 35 >= 10 ? glyphs(row) : [],
    );
    const window = breakWindow(0, 1000, 1200)!;
    expect(isBlankRow(pixels, width, 999) && isBlankRow(pixels, width, 1000)).toBe(true);
    expect(
      chooseBreak(
        pixels.slice(window.top * width * 4, (window.top + window.rows) * width * 4),
        width,
        window,
      ),
    ).toBe(1000);
  });

  it('keeps the fixed break for an image without blank rows', () => {
    const pixels = page(width, 1200, WHITE, INK, (row) => [row % width]);
    const window = breakWindow(0, 1000, 1200)!;
    expect(
      chooseBreak(
        pixels.slice(window.top * width * 4, (window.top + window.rows) * width * 4),
        width,
        window,
      ),
    ).toBe(1000);
  });

  it('keeps the fixed break when every row is one colour per row', () => {
    const pixels = new Uint8ClampedArray(width * 1200 * 4);
    for (let y = 0; y < 1200; y += 1) {
      for (let x = 0; x < width; x += 1)
        pixels.set([(y * 37) % 256, 40, 90, 255], (y * width + x) * 4);
    }
    const window = breakWindow(0, 1000, 1200)!;
    expect(
      chooseBreak(
        pixels.slice(window.top * width * 4, (window.top + window.rows) * width * 4),
        width,
        window,
      ),
    ).toBe(1000);
  });

  it('ignores gaps thinner than the minimum and gaps above the search range', () => {
    const thin = page(width, 1200, WHITE, INK, lines(20, BREAK_MIN_GAP_ROWS - 1));
    const window = breakWindow(0, 1000, 1200)!;
    const slice = (pixels: Uint8ClampedArray) =>
      pixels.slice(window.top * width * 4, (window.top + window.rows) * width * 4);
    expect(chooseBreak(slice(thin), width, window)).toBe(1000);
    // A tall image from row 700 to the end; the only gap (rows 690-699) is above the range.
    const tall = page(width, 1200, WHITE, INK, (row) =>
      row >= 700 || row < 690 ? [row % width] : [],
    );
    expect(window.top).toBeGreaterThan(699);
    expect(chooseBreak(slice(tall), width, window)).toBe(1000);
  });

  it('ends the page in the gap below a code block rather than inside the block', () => {
    // The block (rows 0-949) has more blank rows inside it than the page gap below it (950-979)
    // within the window; the text after the gap runs past the fixed break.
    const pixels = codeBlockPage(64, 1200, 950, lines(20, 10), (row) =>
      row >= 980 ? glyphs(row) : [],
    );
    const window = breakWindow(0, 1000, 1200)!;
    const cut = chooseBreak(
      pixels.slice(window.top * width64 * 4, (window.top + window.rows) * width64 * 4),
      width64,
      window,
    );
    expect(cut).toBe(980 - BREAK_KEEP_ROWS);
    expect(isBlankRow(pixels, width64, cut - 1) && isBlankRow(pixels, width64, cut)).toBe(true);
  });

  it('ends the page between code lines when the window lies inside a code block', () => {
    const pixels = codeBlockPage(64, 1200, 1200, lines(20, 10), () => []);
    const window = breakWindow(0, 1000, 1200)!;
    expect(
      chooseBreak(
        pixels.slice(window.top * width64 * 4, (window.top + window.rows) * width64 * 4),
        width64,
        window,
      ),
    ).toBe(985);
  });

  it('keeps a few blank rows above the next page when the gap is long', () => {
    // Content ends at row 900; rows 900-1199 are blank except a line at 995-1010.
    const pixels = page(width, 1200, WHITE, INK, (row) =>
      row < 900 || (row >= 995 && row <= 1010) ? glyphs(row) : [],
    );
    const window = breakWindow(0, 1000, 1200)!;
    expect(
      chooseBreak(
        pixels.slice(window.top * width * 4, (window.top + window.rows) * width * 4),
        width,
        window,
      ),
    ).toBe(995 - BREAK_KEEP_ROWS);
  });
});

describe('planPageRows', () => {
  it('covers every row once and ends each page inside a gap or at the fixed break', () => {
    const width = 40;
    const total = 10_000;
    const pixels = page(width, total, WHITE, INK, lines(23, 9));
    const { read } = pageReader(width, total, pixels);
    const pages = planPageRows(total, 1000, width, read);
    let top = 0;
    for (const [index, span] of pages.entries()) {
      expect(span.top).toBe(top);
      expect(span.height).toBeGreaterThan(0);
      expect(span.height).toBeLessThanOrEqual(1000);
      const last = index === pages.length - 1;
      if (!last) {
        expect(span.height).toBeGreaterThanOrEqual(1000 - Math.floor(1000 * BREAK_SEARCH_RATIO));
        const cut = span.top + span.height;
        expect(isBlankRow(pixels, width, cut - 1) && isBlankRow(pixels, width, cut)).toBe(true);
      }
      top += span.height;
    }
    expect(top).toBe(total);
  });

  it('falls back to the fixed rows for an image without gaps', () => {
    const width = 40;
    const pixels = page(width, 3500, WHITE, INK, (row) => [row % width]);
    const { read } = pageReader(width, 3500, pixels);
    expect(planPageRows(3500, 1000, width, read)).toEqual([
      { top: 0, height: 1000 },
      { top: 1000, height: 1000 },
      { top: 2000, height: 1000 },
      { top: 3000, height: 500 },
    ]);
  });

  it('reads only the windows around each break, in increasing row order', () => {
    const width = 40;
    const pixels = page(width, 3500, WHITE, INK, lines(23, 9));
    const { read, reads } = pageReader(width, 3500, pixels);
    planPageRows(3500, 1000, width, read);
    expect(reads.length).toBe(3);
    for (const [index, window] of reads.entries()) {
      expect(window.rows).toBeLessThanOrEqual(
        Math.floor(1000 * BREAK_SEARCH_RATIO) + BREAK_MIN_GAP_ROWS,
      );
      if (index) expect(window.top).toBeGreaterThan(reads[index - 1]!.top + reads[index - 1]!.rows);
    }
  });
});
