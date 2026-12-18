import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runScrollProbe } from '@/features/diagnostics/scrollProbe';

function fixture(start = 120) {
  document.body.innerHTML =
    '<main style="overflow-y:auto"><section data-turn data-turn-id="fixture-private-id">private fixture text</section></main>';
  const scroller = document.querySelector('main')!;
  const turn = scroller.firstElementChild!;
  const moves: number[] = [];
  let scrollHeight = 480;
  let offset = 0;
  Object.defineProperties(scroller, {
    clientHeight: { value: 160, configurable: true },
    scrollHeight: { get: () => scrollHeight },
    scrollTo: {
      configurable: true,
      value: ({ top }: { top: number }) => {
        moves.push(top);
        scroller.scrollTop = Math.min(scrollHeight - scroller.clientHeight, Math.max(0, top));
      },
    },
  });
  const rect = (top: number, height: number) => new DOMRect(0, top, 400, height);
  scroller.getBoundingClientRect = () => rect(0, 160);
  turn.getBoundingClientRect = () => rect(100 + offset - scroller.scrollTop, 300);
  scroller.scrollTop = start;
  return {
    scroller,
    moves,
    prepend: () => {
      const older = document.createElement('section');
      older.setAttribute('data-turn', '');
      older.setAttribute('data-turn-id', 'older-fixture-private-id');
      scroller.prepend(older);
      scrollHeight += 200;
      offset += 200;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  vi.stubGlobal('location', new URL('https://chatgpt.com/c/fixture-private-url'));
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  document.elementsFromPoint = () => [];
  document.elementFromPoint = () => null;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function completeProbe(quietWindowMs = 0) {
  const pending = runScrollProbe(quietWindowMs, 1);
  await vi.runAllTimersAsync();
  return pending;
}

describe('ChatGPT scroll diagnostics', () => {
  it('measures both endpoints and restores the original anchor without exporting page data', async () => {
    const { scroller, moves } = fixture();
    const report = await completeProbe();
    expect(report).toMatchObject({
      status: 'completed',
      topLoad: { reachedTop: true },
      walk: { reachedBottom: true, maxScrollTopVsRequestedPx: 0 },
      restore: { method: 'anchor', restored: true, errorPx: 0 },
    });
    expect(moves[0]).toBe(0);
    expect(scroller.scrollTop).toBe(120);
    expect(JSON.stringify(report)).not.toMatch(/private|chatgpt\.com/);
  });

  it('measures delayed prepending and restores the same visible turn after its numeric position changes', async () => {
    const { scroller, prepend } = fixture();
    setTimeout(prepend, 250);
    const report = await completeProbe(500);
    expect(report).toMatchObject({
      topLoad: { olderTurnRounds: 1, scrollHeightAfter: 680 },
      restore: { restored: true, method: 'anchor' },
    });
    expect(scroller.scrollTop).toBe(320);
  });

  it('restores the view when visibility is lost during the walk', async () => {
    const { scroller } = fixture();
    setTimeout(() => vi.spyOn(document, 'hidden', 'get').mockReturnValue(true), 130);
    const report = await completeProbe();
    expect(report).toMatchObject({ status: 'target_changed', restore: { restored: true } });
    expect(scroller.scrollTop).toBe(120);
  });

  it('restores the view after a scrolling error and exports only a fixed status', async () => {
    const { scroller } = fixture();
    const scroll = scroller.scrollTo;
    Object.defineProperty(scroller, 'scrollTo', {
      value: vi.fn(({ top }: ScrollToOptions) => {
        if (top === 128) throw new Error('private page exception');
        scroll({ top: top ?? 0 });
      }),
    });
    const report = await completeProbe();
    expect(report).toMatchObject({ status: 'measurement_failed', restore: { restored: true } });
    expect(scroller.scrollTop).toBe(120);
    expect(JSON.stringify(report)).not.toContain('private page exception');
  });

  it('preserves the original gap from the bottom', async () => {
    const { scroller } = fixture(318);
    const report = await completeProbe();
    expect(report).toMatchObject({ restore: { method: 'bottom', restored: true, errorPx: 0 } });
    expect(scroller.scrollTop).toBe(318);
  });

  it('rejects a competing probe and still finishes the original run', async () => {
    fixture();
    const first = runScrollProbe(0, 1);
    expect(await runScrollProbe(0, 1)).toMatchObject({ status: 'already_running' });
    await vi.runAllTimersAsync();
    expect(await first).toMatchObject({ status: 'completed' });
  });

  it.each([false, true])(
    'uses the grid without turn markers only for a safe region (sidebar: %s)',
    async (sidebar) => {
      const { scroller, moves } = fixture();
      if (sidebar) scroller.setAttribute('role', 'navigation');
      scroller.firstElementChild!.removeAttribute('data-turn');
      vi.stubGlobal('innerWidth', 800);
      vi.stubGlobal('innerHeight', 400);
      Object.defineProperty(scroller, 'clientHeight', { value: 240, configurable: true });
      scroller.getBoundingClientRect = () => new DOMRect(200, 50, 600, 300);
      document.elementsFromPoint = (x, y) => (x >= 200 && y >= 50 && y < 350 ? [scroller] : []);
      const report = await completeProbe();
      if (sidebar) {
        expect(report).toMatchObject({ status: 'no_conversation_scroller' });
        expect(moves).toEqual([]);
      } else {
        expect(report).toMatchObject({
          status: 'completed',
          scroller: { selection: 'grid', foundTurnSelector: false },
          hints: { virtualized: null },
          restore: { restored: true },
        });
        expect(scroller.scrollTop).toBe(120);
      }
    },
  );

  it('rejects a page other than a ChatGPT conversation', async () => {
    vi.stubGlobal('location', new URL('https://example.com/c/test'));
    expect(await runScrollProbe()).toEqual({ probeVersion: 6, status: 'unsupported_page' });
  });
});

type Layout = {
  header?: number;
  composerTop?: number;
  layer?: 'transparent' | 'hidden' | 'modal';
  fixedAncestor?: boolean;
  blocks?: 'none' | 'message' | 'structural';
  contentsWrapper?: boolean;
  scrollHeight?: number;
  start?: number;
};

// Viewport and scroller sizes reported by the v4 run on a real ChatGPT conversation.
function chatgptLayout({
  header = 0,
  composerTop,
  layer,
  fixedAncestor = false,
  blocks = 'none',
  contentsWrapper = false,
  scrollHeight = 74547,
  start = 17757,
}: Layout) {
  vi.stubGlobal('innerWidth', 1000);
  vi.stubGlobal('innerHeight', 631);
  document.body.innerHTML =
    '<div id="app"><main style="overflow-y:auto"><div id="page-header"></div><div id="thread"></div></main><form id="composer"></form></div><div id="layer"></div>';
  const get = (selector: string) => document.querySelector<HTMLElement>(selector)!;
  const app = get('#app');
  const scroller = get('main');
  const headerEl = get('#page-header');
  const thread = get('#thread');
  const composer = get('#composer');
  const layerEl = get('#layer');
  const moves: number[] = [];
  Object.defineProperties(scroller, {
    clientHeight: { value: 631, configurable: true },
    scrollHeight: { value: scrollHeight, configurable: true },
    scrollTo: {
      configurable: true,
      value: ({ top }: { top: number }) => {
        moves.push(top);
        scroller.scrollTop = Math.min(scrollHeight - 631, Math.max(0, top));
      },
    },
  });
  const viewport = () => new DOMRect(0, 0, 1000, 631);
  scroller.getBoundingClientRect = viewport;
  app.getBoundingClientRect = viewport;
  if (fixedAncestor) app.style.position = 'fixed';
  if (header) {
    headerEl.style.position = 'sticky';
    headerEl.getBoundingClientRect = () => new DOMRect(0, 0, 1000, header);
  }
  if (composerTop !== undefined) {
    composer.getBoundingClientRect = () => new DOMRect(200, composerTop, 600, 631 - composerTop);
  }
  if (layer) {
    layerEl.style.position = 'fixed';
    if (layer === 'hidden') layerEl.style.opacity = '0';
    if (layer === 'modal') layerEl.setAttribute('role', 'dialog');
    else layerEl.style.pointerEvents = 'none';
    layerEl.getBoundingClientRect = viewport;
  }
  if (blocks !== 'none') {
    thread.getBoundingClientRect = () => new DOMRect(0, -scroller.scrollTop, 1000, scrollHeight);
    // A display:contents wrapper has no box of its own; its children lay out in the thread.
    const parent = contentsWrapper ? document.createElement('div') : thread;
    if (contentsWrapper) {
      parent.style.display = 'contents';
      thread.append(parent);
    }
    for (let i = 0; i < 6; i++) {
      const block = document.createElement(blocks === 'message' ? 'div' : 'article');
      if (blocks === 'message') {
        block.setAttribute('data-message-author-role', i % 2 ? 'assistant' : 'user');
        block.setAttribute('data-message-id', `private-message-${i}`);
      }
      block.textContent = `private block ${i}`;
      block.getBoundingClientRect = () => new DOMRect(0, i * 300 - scroller.scrollTop, 1000, 300);
      parent.append(block);
    }
  }
  // Hit testing skips pointer-events:none layers, as Chrome does.
  document.elementFromPoint = (x, y) => {
    if (layer === 'modal') return layerEl;
    if (composerTop !== undefined && y >= composerTop && x >= 200 && x < 800) return composer;
    if (header && y < header) return headerEl;
    return scroller;
  };
  document.elementsFromPoint = () => (layer === 'modal' ? [layerEl, scroller] : [scroller]);
  scroller.scrollTop = start;
  return { scroller, moves };
}

describe('visible band on the ChatGPT layout', () => {
  it.each([
    ['a full-viewport pointer-events:none layer', { layer: 'transparent' } as Layout],
    ['a fixed ancestor of the scroller', { fixedAncestor: true } as Layout],
  ])('keeps a positive band when %s covers the scroller (v4 regression)', async (_, layout) => {
    const { scroller } = chatgptLayout(layout);
    const report = await completeProbe();
    expect(report).toMatchObject({
      status: 'completed',
      failure: null,
      scroller: { selection: 'grid', byGrid: { scrollHeight: 74547, clientHeight: 631 } },
      band: { top: 0, bottom: 631, height: 631, valid: true, failureReason: null },
      walk: { reachedBottom: true },
      restore: { restored: true, errorPx: 0 },
    });
    expect(scroller.scrollTop).toBe(17757);
  });

  it('excludes the sticky header, the overlapping composer and hidden layers', async () => {
    chatgptLayout({ header: 56, composerTop: 480, layer: 'hidden', fixedAncestor: true });
    const report = await completeProbe();
    expect(report).toMatchObject({
      status: 'completed',
      band: {
        top: 56,
        bottom: 480,
        height: 424,
        valid: true,
        limitedBy: { top: 'pinned_bar', bottom: 'covering_element' },
        hitTest: { available: true },
      },
      walk: { step: 339 },
    });
    if (!('floating' in report)) throw new Error('floating is missing');
    expect(report.floating.map((item) => item.role).sort()).toEqual([
      'hidden',
      'scroller_ancestor',
      'top_bar',
    ]);
  });

  it.each([
    ['scroller_covered', { layer: 'modal' } as Layout],
    ['band_too_small', { header: 300, composerTop: 351 } as Layout],
  ])('records %s without scrolling the page', async (reason, layout) => {
    const { scroller, moves } = chatgptLayout(layout);
    const report = await completeProbe();
    expect(report).toMatchObject({
      status: 'measurement_failed',
      failure: { stage: 'visible_band', reason, scrollStarted: false },
      band: { valid: false, failureReason: reason },
      restore: { method: 'not_scrolled', restored: true, errorPx: 0 },
    });
    if (!('band' in report)) throw new Error('band is missing');
    expect(report.band.height).toBeGreaterThanOrEqual(0);
    expect(moves).toEqual([]);
    expect(scroller.scrollTop).toBe(17757);
  });
});

describe('turn detection without ChatGPT turn markers', () => {
  it('finds repeated blocks behind a display:contents wrapper', async () => {
    chatgptLayout({ blocks: 'structural', contentsWrapper: true, scrollHeight: 1800, start: 600 });
    const report = await completeProbe();
    expect(report).toMatchObject({
      status: 'completed',
      turnDetection: { source: 'structural', structuralBlocks: 6, structuralTag: 'ARTICLE' },
      contentAtStart: { mountedTurns: 6 },
      restore: { restored: true },
    });
  });

  it.each([
    ['message_marker', 'message'],
    ['structural', 'structural'],
  ] as const)('counts mounted blocks from %s', async (source, blocks) => {
    const { scroller } = chatgptLayout({ blocks, scrollHeight: 1800, start: 600 });
    const report = await completeProbe();
    expect(report).toMatchObject({
      status: 'completed',
      turnDetection: { source, turnMarkers: 0 },
      contentAtStart: { mountedTurns: 6 },
      walk: { distinctTurnsSeen: 6 },
      restore: { method: 'anchor', restored: true, errorPx: 0 },
    });
    if (source === 'structural') {
      expect(report).toMatchObject({
        turnDetection: { structuralBlocks: 6, structuralTag: 'ARTICLE', structuralDepth: 1 },
        walk: { distinctTurnsKey: 'content_offset' },
      });
    }
    expect(scroller.scrollTop).toBe(600);
    expect(JSON.stringify(report)).not.toMatch(/private|chatgpt\.com/);
  });
});

// Values reported by the v5 run on a real ChatGPT conversation: a 52px sticky header, a 579px
// band, scrollHeight 25464 at the start, 22695 at the top and 25510 at the bottom, 54 walk
// steps, no turn detection and an element at the band bottom that does not move with scrolling.
// The list keeps about 1000px above and below the view mounted and creates new elements on remount.
function chatgptV5Layout() {
  vi.stubGlobal('innerWidth', 1000);
  vi.stubGlobal('innerHeight', 631);
  document.body.innerHTML =
    '<main style="overflow-y:auto"><div id="page-header" style="position:sticky"></div><div id="thread"></div><button id="to-bottom" style="position:absolute"></button></main>';
  const scroller = document.querySelector('main')!;
  const header = document.querySelector<HTMLElement>('#page-header')!;
  const thread = document.querySelector<HTMLElement>('#thread')!;
  const button = document.querySelector<HTMLElement>('#to-bottom')!;
  const tags = ['p', 'ul', 'pre', 'h3', 'table', 'div', 'blockquote'];
  const count = 112;
  let spacer = 3000;
  let pad = 64;
  const height = () => spacer + count * 200 + pad;
  const mounted = new Map<number, HTMLElement>();
  const offsetOf = (i: number) => spacer + i * 200;
  const render = () => {
    const lo = scroller.scrollTop - 1000;
    const hi = scroller.scrollTop + 631 + 1000;
    for (const [i, el] of mounted) {
      if (offsetOf(i) + 200 < lo || offsetOf(i) > hi) {
        el.remove();
        mounted.delete(i);
      }
    }
    for (let i = 0; i < count; i++) {
      if (mounted.has(i) || offsetOf(i) + 200 < lo || offsetOf(i) > hi) continue;
      const el = document.createElement(tags[i % tags.length]!);
      el.textContent = `private paragraph ${i}`;
      el.getBoundingClientRect = () => new DOMRect(0, offsetOf(i) - scroller.scrollTop, 1000, 200);
      mounted.set(i, el);
      thread.append(el);
    }
  };
  Object.defineProperties(scroller, {
    clientHeight: { value: 631, configurable: true },
    scrollHeight: { get: height, configurable: true },
    scrollTo: {
      configurable: true,
      value: ({ top }: { top: number }) => {
        scroller.scrollTop = Math.min(height() - 631, Math.max(0, top));
        // Estimated heights above the view are replaced by smaller real heights at the top,
        // and items rendered on the way down make the list longer below the view.
        if (top === 0 && spacer === 3000) spacer = 231;
        if (spacer === 231 && pad === 64 && scroller.scrollTop >= 15000) pad = 64 + 2815;
        render();
      },
    },
  });
  scroller.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 631);
  header.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 52);
  thread.getBoundingClientRect = () => new DOMRect(0, -scroller.scrollTop, 1000, height());
  button.getBoundingClientRect = () => new DOMRect(470, 590, 60, 40);
  const hitAt = (x: number, y: number): Element => {
    if (y < 52) return header;
    if (x >= 470 && x < 530 && y >= 590 && y < 630) return button;
    for (const [i, el] of mounted) {
      const top = offsetOf(i) - scroller.scrollTop;
      if (y >= top && y < top + 200) return el;
    }
    return scroller;
  };
  document.elementFromPoint = (x, y) => hitAt(x, y);
  document.elementsFromPoint = (x, y) => [hitAt(x, y), scroller];
  scroller.scrollTop = 15000;
  render();
  const visibleText = () => hitAt(500, 341).textContent;
  return { scroller, visibleText };
}

describe('v5 measurement on ChatGPT (regression)', () => {
  it('restores the original content after the anchor element was recreated', async () => {
    const { scroller, visibleText } = chatgptV5Layout();
    const before = visibleText();
    const report = await completeProbe();
    expect(report).toMatchObject({
      status: 'completed',
      incompleteReasons: [],
      band: { top: 52, bottom: 631, height: 579, valid: true },
      turnDetection: { source: 'none' },
      topLoad: { reachedTop: true, scrollHeightBefore: 25464, scrollHeightAfter: 22695 },
      walk: {
        steps: 54,
        reachedBottom: true,
        scrollHeightAtEnd: 25510,
        anchorLostSteps: 0,
        anchorUnavailableSteps: 54,
        genericAnchorLostSteps: 0,
        maxGenericAnchorVsScrollTopPx: 463,
      },
      restore: { method: 'content_fingerprint', restored: true, errorPx: 0 },
    });
    expect(visibleText()).toBe(before);
    expect(scroller.scrollTop).toBe(15000 - 2769);
    expect(JSON.stringify(report)).not.toMatch(/private|chatgpt\.com/);
  });

  it('separates elements that stay still from content drift', async () => {
    chatgptV5Layout();
    const report = (await completeProbe()) as unknown as {
      walk: {
        contentDrift: { maxPx: number; staticElements: Array<{ isScroller: boolean }> };
      };
    };
    expect(report.walk.contentDrift).toMatchObject({ maxPx: 0, lostSamples: 0 });
    // The scroller's own blank area also keeps its position; it is reported separately.
    const still = report.walk.contentDrift.staticElements;
    expect(still.filter((item) => item.isScroller)).toEqual([
      expect.objectContaining({ tag: 'MAIN', position: 'scroller' }),
    ]);
    expect(still.filter((item) => !item.isScroller)).toEqual([
      expect.objectContaining({
        tag: 'BUTTON',
        isScroller: false,
        position: 'absolute',
        top: 590,
        height: 40,
        width: 60,
      }),
    ]);
    expect(report).toMatchObject({
      hints: { heightChange: { kind: 'dom_replacement', heuristic: true } },
      turnDetection: {
        turnMarkersInDocument: 0,
        messageMarkersInDocument: 0,
        structuralTrace: [
          expect.objectContaining({ depth: 0, decision: 'descend' }),
          expect.objectContaining({ depth: 1, decision: 'leaf_without_children' }),
        ],
      },
    });
  });

  it('aligns the anchor again when the layout moves after the first correction', async () => {
    const { scroller } = fixture();
    const turn = scroller.firstElementChild!;
    const scroll = scroller.scrollTo;
    let reachedEnd = false;
    let shifted = false;
    let lateOffset = 0;
    Object.defineProperty(scroller, 'scrollTo', {
      configurable: true,
      value: ({ top }: ScrollToOptions) => {
        scroll({ top: top ?? 0 });
        if (scroller.scrollTop >= 320) reachedEnd = true;
        // An image above the anchor finishes loading right after the first restore move.
        if (reachedEnd && !shifted && scroller.scrollTop <= 200) {
          shifted = true;
          lateOffset = 40;
        }
      },
    });
    const original = turn.getBoundingClientRect;
    turn.getBoundingClientRect = () => {
      const r = original.call(turn);
      return new DOMRect(r.x, r.y + lateOffset, r.width, r.height);
    };
    const report = await completeProbe();
    expect(report).toMatchObject({
      status: 'completed',
      restore: { method: 'anchor', restored: true, errorPx: 0, passes: 2 },
    });
    expect(scroller.scrollTop).toBe(160);
  });
});
