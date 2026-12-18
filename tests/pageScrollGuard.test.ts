import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  installPageScrollGuard,
  PAGE_SCROLL_COMMAND,
  PAGE_SCROLL_REPLY,
} from '@/features/scrollCapture/pageScrollGuard';
import {
  createPageScrollClient,
  createPageScrollLog,
  readPageScrollReply,
} from '@/features/scrollCapture/pageScrollClient';

// jsdom has one world, so the page writes and the client run side by side here. The separation
// of the agent's own moves (isolated world) is checked in the Chromium E2E.

const proto = Element.prototype as unknown as Record<string, unknown>;
const intoViewCalls: Element[] = [];

function nativeTop(el: Element) {
  return Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!.get!.call(el) as number;
}

beforeAll(() => {
  // jsdom lacks the scroll methods; stand-ins move scrollTop through the prototype setter and
  // clamp it to the scroll range as a browser does.
  const setter = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!.set!;
  const set = (el: Element, top: number) =>
    setter.call(el, Math.min(Math.max(0, el.scrollHeight - el.clientHeight), Math.max(0, top)));
  proto.scrollTo = function (this: Element, a: unknown, b?: unknown) {
    const top = typeof a === 'object' && a ? (a as { top?: number }).top : (b as number);
    if (top !== undefined) set(this, top);
  };
  proto.scroll = proto.scrollTo;
  proto.scrollBy = function (this: Element, a: unknown, b?: unknown) {
    const by = typeof a === 'object' && a ? (a as { top?: number }).top : (b as number);
    if (by !== undefined) set(this, nativeTop(this) + by);
  };
  proto.scrollIntoView = function (this: Element) {
    intoViewCalls.push(this);
  };
  expect(installPageScrollGuard(PAGE_SCROLL_COMMAND, PAGE_SCROLL_REPLY)).toEqual({
    installed: true,
    reused: false,
  });
});

/** A scroller of 641px over 76,227px of content, with turns of 300px in a wrapper. */
function scroller() {
  const sc = document.createElement('main');
  const wrapper = document.createElement('div');
  sc.append(wrapper);
  const turns: HTMLElement[] = [];
  for (let i = 0; i < 4; i++) {
    const turn = document.createElement('section');
    wrapper.append(turn);
    turns.push(turn);
  }
  document.body.append(sc);
  Object.defineProperty(sc, 'scrollHeight', { configurable: true, get: () => 76227 });
  Object.defineProperty(sc, 'clientHeight', { configurable: true, get: () => 641 });
  let above = 0;
  const rect = (top: number, height: number) =>
    ({ top, bottom: top + height, height, left: 0, right: 100, width: 100 }) as DOMRect;
  sc.getBoundingClientRect = () => rect(0, 641);
  wrapper.getBoundingClientRect = () => rect(-nativeTop(sc), 76227);
  turns.forEach((turn, i) => {
    turn.getBoundingClientRect = () => rect(above + i * 300 - nativeTop(sc) + 200, 300);
  });
  return {
    sc,
    turns,
    /** Content of `px` added above the turns. */
    growAbove(px: number) {
      above += px;
    },
  };
}

afterEach(() => {
  document.body.replaceChildren();
  intoViewCalls.length = 0;
  vi.useRealTimers();
});

describe('page scroll guard', () => {
  it('records page writes in observe mode and lets them through', () => {
    const { sc } = scroller();
    const client = createPageScrollClient(sc);
    expect(client.arm('observe')).toMatchObject({ armed: true, mode: 'observe', total: 0 });
    sc.scrollTop = 900;
    expect(nativeTop(sc)).toBe(900);
    sc.scrollTo({ top: 76227 });
    expect(nativeTop(sc)).toBe(75586);
    const reply = client.take();
    expect(reply?.total).toBe(2);
    expect(reply?.writes.map((w) => [w.api, w.fromTop, w.toTop, w.toMaxTop, w.blocked])).toEqual([
      ['scrollTop', 0, 900, false, false],
      ['scrollTo', 900, 75586, true, false],
    ]);
    expect(client.take()?.writes).toEqual([]);
    client.disarm();
  });

  it('ignores writes that keep the position', () => {
    const { sc } = scroller();
    const client = createPageScrollClient(sc);
    client.arm('observe');
    sc.scrollTop = 0;
    sc.scrollTo({ left: 20 });
    expect(client.take()?.total).toBe(0);
    client.disarm();
  });

  it('drops writes that change the visible content in block mode', () => {
    const { sc } = scroller();
    const client = createPageScrollClient(sc);
    client.arm('observe');
    expect(client.setMode('block')?.mode).toBe('block');
    sc.scrollTo({ top: 76227 });
    sc.scrollTop = 4000;
    sc.scrollBy(0, 300);
    expect(nativeTop(sc)).toBe(0);
    const reply = client.take();
    expect(reply?.blocked).toBe(3);
    expect(reply?.writes.every((w) => w.blocked && !w.preservesView)).toBe(true);
    client.disarm();
  });

  it('lets a write through in block mode when it keeps the middle element in place', () => {
    const { sc, growAbove } = scroller();
    const client = createPageScrollClient(sc);
    client.arm('block');
    sc.dispatchEvent(new Event('scroll'));
    // 4,591px of content appear above the view; the page moves down by as much.
    growAbove(4591);
    sc.scrollTop = 4591;
    expect(nativeTop(sc)).toBe(4591);
    const [write] = client.take()!.writes;
    expect(write).toMatchObject({ api: 'scrollTop', preservesView: true, blocked: false });
    client.disarm();
  });

  it('handles scrollIntoView of descendants only', () => {
    const { sc, turns } = scroller();
    const outside = document.createElement('p');
    document.body.append(outside);
    const client = createPageScrollClient(sc);
    client.arm('block');
    turns[2]!.scrollIntoView();
    outside.scrollIntoView();
    expect(intoViewCalls).toEqual([outside]);
    const [write] = client.take()!.writes;
    expect(write).toMatchObject({ api: 'scrollIntoView', toTop: null, blocked: true });
    client.setMode('observe');
    turns[2]!.scrollIntoView();
    expect(intoViewCalls).toEqual([outside, turns[2]]);
    client.disarm();
  });

  it('removes every shadow on disarm and reports the last writes', () => {
    const { sc } = scroller();
    const client = createPageScrollClient(sc);
    const intoView = proto.scrollIntoView;
    client.arm('observe');
    expect(Object.getOwnPropertyDescriptor(sc, 'scrollTop')).toBeDefined();
    expect(proto.scrollIntoView).not.toBe(intoView);
    sc.scrollTop = 300;
    const last = client.disarm();
    expect(last).toMatchObject({ armed: false, mode: null, total: 1 });
    expect(last?.writes).toHaveLength(1);
    expect(Object.getOwnPropertyDescriptor(sc, 'scrollTop')).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(sc, 'scrollTo')).toBeUndefined();
    expect(proto.scrollIntoView).toBe(intoView);
    sc.scrollTop = 600;
    expect(client.take()).toBeNull();
  });

  it('leaves a page-owned scroll method intact when it cannot arm', () => {
    const { sc } = scroller();
    const client = createPageScrollClient(sc);
    const native = sc.scrollTo;
    Object.defineProperty(sc, 'scrollTo', { configurable: true, value: native });

    expect(client.arm('observe')).toBeNull();
    expect(Object.hasOwn(sc, 'scrollTo')).toBe(true);
    expect(Object.hasOwn(sc, 'scrollTop')).toBe(false);
    expect(sc.scrollTo).toBe(native);
  });

  it('keeps a page replacement installed during capture', () => {
    const { sc } = scroller();
    const client = createPageScrollClient(sc);
    expect(client.arm('observe')?.armed).toBe(true);
    const pageScroll = vi.fn();
    sc.scrollTo = pageScroll;

    client.disarm();
    expect(sc.scrollTo).toBe(pageScroll);
    expect(Object.hasOwn(sc, 'scrollTop')).toBe(false);
  });

  it('moves to a new scroller and answers nothing for the previous one', () => {
    const first = scroller().sc;
    const second = scroller().sc;
    const a = createPageScrollClient(first);
    const b = createPageScrollClient(second);
    a.arm('block');
    b.arm('observe');
    expect(a.take()).toBeNull();
    first.scrollTop = 700;
    expect(nativeTop(first)).toBe(700);
    expect(Object.getOwnPropertyDescriptor(first, 'scrollTop')).toBeUndefined();
    b.disarm();
  });

  it('removes itself when no command arrives within the lease', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    const { sc } = scroller();
    const client = createPageScrollClient(sc, 5000);
    client.arm('block');
    vi.advanceTimersByTime(4000);
    expect(Object.getOwnPropertyDescriptor(sc, 'scrollTop')).toBeDefined();
    vi.advanceTimersByTime(3000);
    expect(Object.getOwnPropertyDescriptor(sc, 'scrollTop')).toBeUndefined();
    sc.scrollTop = 500;
    expect(nativeTop(sc)).toBe(500);
  });

  it('reports page script locations without the page address', () => {
    const { sc } = scroller();
    const client = createPageScrollClient(sc);
    client.arm('observe');
    sc.scrollTop = 1000;
    const [write] = client.take()!.writes;
    for (const frame of write!.frames) {
      expect(frame).toMatch(/^[\w.-]+\.m?js:\d+:\d+$/);
    }
    client.disarm();
  });

  it('is installed once per page', () => {
    expect(installPageScrollGuard(PAGE_SCROLL_COMMAND, PAGE_SCROLL_REPLY)).toEqual({
      installed: true,
      reused: true,
    });
  });
});

describe('page scroll client', () => {
  it('returns null when no guard answers', () => {
    const sc = document.createElement('div');
    document.body.append(sc);
    const client = createPageScrollClient(sc, 45000, 'scanweb:test-nobody', 'scanweb:test-reply');
    expect(client.arm('observe')).toBeNull();
    expect(client.take()).toBeNull();
  });

  it('accepts only well-formed replies and drops unknown frames', () => {
    const write = {
      ms: 680,
      api: 'scrollTo',
      fromTop: 0,
      toTop: 70994.7,
      toMaxTop: true,
      preservesView: false,
      blocked: false,
      frames: [
        '399565.fa9f3ec713.js:1:2218040',
        'https://chatgpt.com/c/PRIVATE:3:4',
        'x'.repeat(300),
      ],
    };
    const reply = readPageScrollReply(
      JSON.stringify({
        armed: true,
        mode: 'observe',
        total: 1,
        blocked: 0,
        dropped: 0,
        writes: [write],
      }),
    );
    expect(reply?.writes[0]?.frames).toEqual(['399565.fa9f3ec713.js:1:2218040']);
    expect(readPageScrollReply(JSON.stringify({ error: 'not_armed_here' }))).toBeNull();
    expect(readPageScrollReply('{')).toBeNull();
    expect(readPageScrollReply(42)).toBeNull();
    expect(
      readPageScrollReply(
        JSON.stringify({
          armed: true,
          mode: 'observe',
          total: 1,
          blocked: 0,
          dropped: 0,
          writes: [{ ...write, api: 'eval' }],
        }),
      ),
    ).toBeNull();
    expect(
      readPageScrollReply(
        JSON.stringify({ armed: true, mode: 'x', total: 1, blocked: 0, dropped: 0, writes: [] }),
      ),
    ).toBeNull();
    const many = readPageScrollReply(
      JSON.stringify({
        armed: true,
        mode: 'block',
        total: 90,
        blocked: 90,
        dropped: 0,
        writes: Array(90).fill(write),
      }),
    );
    expect(many?.writes).toHaveLength(40);
  });

  it('sums the replies of a session for the report', () => {
    const log = createPageScrollLog();
    expect(log.summary()).toMatchObject({ installed: false, total: 0, samples: [] });
    const write = (over: object) => ({
      ms: 1,
      api: 'scrollTop' as const,
      fromTop: 0,
      toTop: 75586,
      toMaxTop: true,
      preservesView: false,
      blocked: false,
      frames: [],
      ...over,
    });
    log.add({ armed: true, mode: 'observe', total: 0, blocked: 0, dropped: 0, writes: [] });
    log.add({
      armed: true,
      mode: 'observe',
      total: 2,
      blocked: 0,
      dropped: 0,
      writes: [write({}), write({ api: 'scrollTo' })],
    });
    log.add(null);
    log.add({
      armed: true,
      mode: 'block',
      total: 25,
      blocked: 23,
      dropped: 0,
      writes: Array.from({ length: 23 }, () => write({ blocked: true, preservesView: false })),
    });
    log.engaged(1);
    const summary = log.summary();
    expect(summary).toMatchObject({
      installed: true,
      mode: 'block',
      engagedAtAttempt: 1,
      total: 25,
      blocked: 23,
      toMaxTop: 25,
      preservesView: 0,
      byApi: { scrollTop: 24, scrollTo: 1 },
    });
    expect(summary.samples).toHaveLength(20);
    expect(summary.samples[0]?.blocked).toBe(false);
    log.engaged(4);
    expect(log.summary().engagedAtAttempt).toBe(1);
  });
});
