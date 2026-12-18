import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { restoreView, snapshotView } from '@/features/scrollCapture/viewRestore';

// Conversation laid out from paragraph heights: turns of paragraphs inside a scroller whose
// viewport is 600px tall at the top of the window. Heights can change to model rendering that
// replaces estimated sizes (content-visibility, virtual lists).
function conversation({ turns = 40, perTurn = 4, height = 150, start = 6000 } = {}) {
  document.body.innerHTML = '<main></main>';
  const sc = document.querySelector('main')!;
  const heights = new Map<Element, number>();
  const paragraphs: HTMLElement[] = [];
  for (let t = 0; t < turns; t++) {
    const turn = document.createElement('article');
    turn.setAttribute('data-turn', '');
    turn.setAttribute('data-turn-id', `private-turn-${t}`);
    for (let p = 0; p < perTurn; p++) {
      const el = document.createElement('p');
      el.textContent = `private paragraph ${t}-${p}`;
      heights.set(el, height);
      paragraphs.push(el);
      turn.append(el);
    }
    sc.append(turn);
  }
  const layout = () => {
    const tops = new Map<Element, { top: number; height: number }>();
    let y = 0;
    for (const turn of Array.from(sc.children)) {
      const top = y;
      for (const el of Array.from(turn.children)) {
        const h = heights.get(el) ?? height;
        tops.set(el, { top: y, height: h });
        y += h;
      }
      tops.set(turn, { top, height: y - top });
    }
    return { tops, total: y };
  };
  const rectOf = (el: Element) => {
    const box = layout().tops.get(el);
    if (!box) return new DOMRect(0, 0, 0, 0);
    return new DOMRect(0, box.top - sc.scrollTop, 800, box.height);
  };
  Object.defineProperties(sc, {
    clientHeight: { value: 600, configurable: true },
    scrollHeight: { get: () => layout().total, configurable: true },
    scrollTo: {
      configurable: true,
      value: ({ top }: { top: number }) => {
        sc.scrollTop = Math.min(layout().total - 600, Math.max(0, top));
      },
    },
  });
  sc.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  Element.prototype.getBoundingClientRect = function (this: Element) {
    return rectOf(this);
  };
  document.elementsFromPoint = (_x: number, y: number) => {
    const hits: Element[] = [];
    for (const [el, box] of layout().tops) {
      const top = box.top - sc.scrollTop;
      if (y >= top && y < top + box.height) hits.push(el);
    }
    // Paragraphs are drawn over their turn.
    hits.sort((a, b) => Number(b.tagName === 'P') - Number(a.tagName === 'P'));
    return [...hits, sc];
  };
  sc.scrollTo({ top: start });
  const centreText = () => document.elementsFromPoint(400, 300)[0]?.textContent;
  return { sc, heights, paragraphs, centreText };
}

const view = { top: 0, bottom: 600, left: 0, right: 800 };
const deps = (sc: HTMLElement) => ({
  move: (top: number) => sc.scrollTo({ top, behavior: 'instant' }),
  settle: async () => {},
  blocks: () => Array.from(sc.querySelectorAll('[data-turn]')),
  keyOf: (el: Element) => el.getAttribute('data-turn-id') ?? '',
});
const snapshot = (sc: HTMLElement) =>
  snapshotView({ scroller: sc, view, refTop: 0, refBottom: 600, ...deps(sc) });

const originalRect = Element.prototype.getBoundingClientRect;
beforeEach(() => {
  vi.stubGlobal('getComputedStyle', () => ({ position: 'static' }));
});
afterEach(() => {
  Element.prototype.getBoundingClientRect = originalRect;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe('restore of the original view (v3 measurement on ChatGPT, regression)', () => {
  // v3: restore.restored false after the scroll height grew from 32,443px to 42,747px.
  it('aligns the visible paragraph after the content above grew and the turn text changed', async () => {
    const { sc, heights, paragraphs, centreText } = conversation();
    const before = centreText();
    const snap = snapshot(sc);
    // Rendering replaces estimated heights above the view (+10,304px in total) and a turn gains
    // text, as hover controls or labels do.
    for (const el of paragraphs.slice(0, 32)) heights.set(el, 150 + 322);
    for (const turn of Array.from(sc.children))
      turn.append(document.createTextNode(' private label'));
    sc.scrollTo({ top: 1e9 });
    const result = await restoreView(snap, deps(sc));
    expect(result).toMatchObject({
      method: 'content_anchor',
      restored: true,
      errorPx: 0,
      failureReason: null,
      original: { scrollTop: 6000, scrollHeight: 24000, atBottom: false },
      final: { scrollTop: 16304, scrollHeight: 34304 },
      anchors: { captured: 3, block: true, attached: 3, changed: 0, checked: 3, agreeing: 3 },
    });
    expect(centreText()).toBe(before);
    expect(JSON.stringify(result)).not.toMatch(/private/);
  });

  it('finds the paragraph again by content after its element was recreated', async () => {
    const { sc, heights, paragraphs, centreText } = conversation();
    const before = centreText();
    const snap = snapshot(sc);
    for (const el of paragraphs.slice(0, 32)) heights.set(el, 300);
    for (const el of paragraphs) {
      const copy = el.cloneNode(true) as HTMLElement;
      heights.set(copy, heights.get(el)!);
      el.replaceWith(copy);
    }
    sc.scrollTo({ top: 0 });
    const result = await restoreView(snap, deps(sc));
    expect(result).toMatchObject({
      method: 'content_fingerprint',
      restored: true,
      errorPx: 0,
      anchors: { captured: 3, attached: 0, refound: 3, agreeing: 3 },
    });
    expect(centreText()).toBe(before);
  });

  it('records the positions and the reason when the content cannot be found', async () => {
    const { sc, heights, paragraphs } = conversation();
    const snap = snapshot(sc);
    for (const el of paragraphs.slice(0, 32)) heights.set(el, 472);
    for (const el of paragraphs) el.append(document.createTextNode(' private edit'));
    sc.scrollTo({ top: 1e9 });
    const result = await restoreView(snap, deps(sc));
    expect(result).toMatchObject({
      method: 'numeric',
      restored: false,
      errorPx: null,
      failureReason: 'anchor_not_found',
      original: { scrollTop: 6000, scrollHeight: 24000, clientHeight: 600, bottomGap: 17400 },
      final: { scrollTop: 6000, scrollHeight: 34304 },
      anchors: { captured: 3, attached: 0, changed: 3, refound: 0, checked: 0 },
      blocksAtSnapshot: 40,
      blocksAtRestore: 40,
    });
    expect(JSON.stringify(result)).not.toMatch(/private/);
  });

  it('cannot verify a changed layout from an empty element at the original position', async () => {
    const { sc, heights, paragraphs } = conversation();
    for (const el of paragraphs) el.textContent = '';
    const { move, settle } = deps(sc);
    const snap = snapshotView({ scroller: sc, view, refTop: 0, refBottom: 600 });
    heights.set(paragraphs[0]!, 189);
    move(0);

    await expect(restoreView(snap, { move, settle })).resolves.toMatchObject({
      restored: false,
      failureReason: 'no_anchor_height_changed',
      numericDeltaPx: 0,
      original: { scrollTop: 6000, scrollHeight: 24000 },
      final: { scrollTop: 6000, scrollHeight: 24039 },
    });
  });

  it('keeps the gap from the end when the view started at the end', async () => {
    const { sc, heights, paragraphs } = conversation({ start: 1e9 });
    const snap = snapshot(sc);
    for (const el of paragraphs.slice(0, 32)) heights.set(el, 472);
    sc.scrollTo({ top: 0 });
    const result = await restoreView(snap, deps(sc));
    expect(result).toMatchObject({
      method: 'bottom',
      restored: true,
      errorPx: 0,
      failureReason: null,
      original: { atBottom: true, bottomGap: 0 },
      final: { scrollTop: 33704, bottomGap: 0 },
      anchors: { captured: 0 },
    });
  });
});
