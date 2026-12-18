/**
 * Page breaks for PDF export, chosen from pixels only.
 *
 * A page holds at most `pageRows` source rows (the rows that fit on the paper at the paper
 * width). Its fixed break is the row after them. A short way above the fixed break, the rows
 * are searched for a blank band: consecutive rows of the background colour only. When one is
 * found the page ends inside it, so a text line or a figure is not cut across two pages; when
 * none is found the page ends at the fixed break.
 *
 * Columns that keep one colour over the searched rows (a scrollbar, a side panel, a vertical
 * rule, the page margins) say nothing about where content starts and ends, so they are left
 * out. Of the remaining pixels, a row of one colour is a candidate. The background is the colour
 * of the most candidate rows among the colours of the columns just outside the remaining ones,
 * so the gaps of the page around a box (a code block, a bubble) come before the gaps inside it;
 * when the searched rows lie inside the box, its colour is the one outside. Without such a
 * colour, the colour shared by most candidate rows is the background. Any background colour
 * works: white, coloured or dark.
 */

/** Part of a full page searched above the fixed break. */
export const BREAK_SEARCH_RATIO = 0.2;
/** Consecutive blank rows that a break needs. */
export const BREAK_MIN_GAP_ROWS = 3;
/** Blank rows of a long band that go to the top of the next page. */
export const BREAK_KEEP_ROWS = 8;
/** Largest difference per colour channel between pixels of one colour. */
export const BREAK_TOLERANCE = 16;

/** Source rows of one page. */
export type PageRows = { top: number; height: number };

/** Rows read to choose where a page ends: `rows` rows from `top`, around the fixed break. */
export type BreakWindow = { top: number; rows: number; fixed: number };

/**
 * Rows to read for the page that starts at `top`, or null when the remaining rows fit on it.
 * The window starts the search range above the fixed break and ends a few rows below it, so a
 * band that the fixed break already falls into is seen whole.
 */
export function breakWindow(top: number, pageRows: number, total: number): BreakWindow | null {
  const fixed = top + pageRows;
  if (fixed >= total) return null;
  const search = Math.max(BREAK_MIN_GAP_ROWS, Math.floor(pageRows * BREAK_SEARCH_RATIO));
  const from = Math.max(top + 1, fixed - search);
  const to = Math.min(total, fixed + BREAK_MIN_GAP_ROWS);
  return { top: from, rows: to - from, fixed };
}

/** Whether each row of RGBA `pixels` (`width` × `rows`) is blank, as described above. */
export function blankRows(
  pixels: Uint8ClampedArray,
  width: number,
  rows: number,
  tolerance = BREAK_TOLERANCE,
): boolean[] {
  const low = new Uint8ClampedArray(width * 3).fill(255);
  const high = new Uint8ClampedArray(width * 3);
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < width; x += 1) {
      for (let c = 0; c < 3; c += 1) {
        const value = pixels[(y * width + x) * 4 + c]!;
        const k = x * 3 + c;
        if (value < low[k]!) low[k] = value;
        if (value > high[k]!) high[k] = value;
      }
    }
  }
  const changing: number[] = [];
  for (let x = 0; x < width; x += 1) {
    const k = x * 3;
    if (
      high[k]! - low[k]! > tolerance ||
      high[k + 1]! - low[k + 1]! > tolerance ||
      high[k + 2]! - low[k + 2]! > tolerance
    ) {
      changing.push(x);
    }
  }

  // The colour of each single-colour row, or null for a row with content.
  const colours: (readonly [number, number, number] | null)[] = [];
  for (let y = 0; y < rows; y += 1) {
    const first = (y * width + (changing[0] ?? 0)) * 4;
    const colour = [pixels[first]!, pixels[first + 1]!, pixels[first + 2]!] as const;
    let single = true;
    for (const x of changing) {
      const i = (y * width + x) * 4;
      if (
        Math.abs(pixels[i]! - colour[0]) > tolerance ||
        Math.abs(pixels[i + 1]! - colour[1]) > tolerance ||
        Math.abs(pixels[i + 2]! - colour[2]) > tolerance
      ) {
        single = false;
        break;
      }
    }
    colours.push(single ? colour : null);
  }

  const same = (a: readonly number[], b: readonly number[]) =>
    Math.abs(a[0]! - b[0]!) <= tolerance &&
    Math.abs(a[1]! - b[1]!) <= tolerance &&
    Math.abs(a[2]! - b[2]!) <= tolerance;

  // The page colour around the content: the columns just outside the changing ones.
  const edges: (readonly number[])[] = [];
  const left = changing[0];
  const right = changing[changing.length - 1];
  for (const x of [left === undefined ? -1 : left - 1, right === undefined ? width : right + 1]) {
    if (x >= 0 && x < width) edges.push([pixels[x * 4]!, pixels[x * 4 + 1]!, pixels[x * 4 + 2]!]);
  }

  const votes = new Map<number, { count: number; colour: readonly [number, number, number] }>();
  for (const colour of colours) {
    if (!colour) continue;
    const key = ((colour[0] >> 4) << 8) | ((colour[1] >> 4) << 4) | (colour[2] >> 4);
    const vote = votes.get(key) ?? { count: 0, colour };
    vote.count += 1;
    votes.set(key, vote);
  }
  let background: readonly [number, number, number] | null = null;
  let most = 0;
  let edgeBackground: readonly [number, number, number] | null = null;
  let edgeMost = 0;
  for (const { count, colour } of votes.values()) {
    if (count > most) {
      most = count;
      background = colour;
    }
    if (count > edgeMost && edges.some((edge) => same(edge, colour))) {
      edgeMost = count;
      edgeBackground = colour;
    }
  }
  const chosen = edgeBackground ?? background;
  return colours.map((colour) => colour !== null && chosen !== null && same(colour, chosen));
}

/**
 * Row where the page ends, from the RGBA pixels of `window`. The lowest blank band of at least
 * {@link BREAK_MIN_GAP_ROWS} rows that starts above the fixed break is used: the page ends at the
 * fixed break when that falls inside the band, otherwise at the middle of the band (at most
 * {@link BREAK_KEEP_ROWS} rows above its end). Without such a band the page ends at the fixed break.
 */
export function chooseBreak(pixels: Uint8ClampedArray, width: number, window: BreakWindow): number {
  const blank = blankRows(pixels, width, window.rows);
  let end = window.rows;
  for (let row = window.rows - 1; row >= -1; row -= 1) {
    if (row >= 0 && blank[row]) continue;
    const start = row + 1;
    const length = end - start;
    if (length >= BREAK_MIN_GAP_ROWS && window.top + start < window.fixed) {
      const bandEnd = window.top + end;
      if (bandEnd > window.fixed) return window.fixed;
      return bandEnd - Math.min(Math.ceil(length / 2), BREAK_KEEP_ROWS);
    }
    end = row;
  }
  return window.fixed;
}

/** Pages of `pageRows` rows over `total` rows, each ending at its fixed break. */
export function fixedPageRows(total: number, pageRows: number): PageRows[] {
  const pages: PageRows[] = [];
  for (let top = 0; top < total; top += pageRows) {
    pages.push({ top, height: Math.min(pageRows, total - top) });
  }
  return pages;
}

/**
 * Pages over `total` source rows, each ending at a blank band or at its fixed break.
 * `read` returns the RGBA pixels (`width` wide) of the rows of a window; it is called once per
 * page break, with windows in increasing row order.
 */
export function planPageRows(
  total: number,
  pageRows: number,
  width: number,
  read: (window: BreakWindow) => Uint8ClampedArray,
): PageRows[] {
  const pages: PageRows[] = [];
  for (let top = 0; top < total;) {
    const window = breakWindow(top, pageRows, total);
    const bottom = window ? chooseBreak(read(window), width, window) : total;
    pages.push({ top, height: bottom - top });
    top = bottom;
  }
  return pages;
}
