// Watch over the scroll position writes of page scripts during a scroll capture.
//
// `installPageScrollGuard` runs in the main world of the page (`scripting.executeScript` with
// `world: 'MAIN'`), where the page's own scripts live. It shadows the scroll setters of one
// element, the captured scroller: `scrollTop`, `scrollTo`, `scroll` and `scrollBy` on the element
// itself and `scrollIntoView` for its descendants. The capture agent runs in the isolated world
// of the extension, where these shadows do not exist, so its own moves always reach the browser
// directly and every write the guard sees comes from a page script.
//
// In `observe` mode each write goes through and is recorded. In `block` mode a write that would
// change the visible content is dropped; a write that keeps the element in the middle of the
// scroller where it was (a page compensating a height change above the view) still goes through.
//
// The agent talks to the guard with DOM events dispatched on the scroller: DOM events reach the
// listeners of both worlds, and the command and the reply cross as JSON strings. Without a
// command for `leaseMs` the guard removes itself, so a capture that ended without `disarm` does
// not leave the page modified.
//
// The installer is serialized by `executeScript`: it must not use anything outside its body.

export const PAGE_SCROLL_COMMAND = 'scanweb:page-scroll-command';
export const PAGE_SCROLL_REPLY = 'scanweb:page-scroll-reply';

export type PageScrollMode = 'observe' | 'block';
export type PageScrollApi = 'scrollTop' | 'scrollTo' | 'scroll' | 'scrollBy' | 'scrollIntoView';

export type PageScrollCommand =
  | { op: 'arm'; mode: PageScrollMode; leaseMs: number }
  | { op: 'mode'; mode: PageScrollMode }
  | { op: 'take' }
  | { op: 'disarm' };

export type PageWrite = {
  /** Time since the guard was armed (ms). */
  ms: number;
  api: PageScrollApi;
  fromTop: number;
  /** Requested position after clamping to the scroll range; null when unknown (scrollIntoView). */
  toTop: number | null;
  toMaxTop: boolean;
  /** The element in the middle of the scroller would stay where it was after the write. */
  preservesView: boolean;
  blocked: boolean;
  /** Up to three page script locations (`file.js:line:column`) of the calling code. */
  frames: string[];
};

export type PageScrollReply = {
  armed: boolean;
  mode: PageScrollMode | null;
  /** Writes that would move the position, since the guard was armed. */
  total: number;
  blocked: number;
  /** Writes counted in `total` but left out of `writes` (more than the guard keeps). */
  dropped: number;
  /** Writes since the previous reply that carried them. */
  writes: PageWrite[];
};

export function installPageScrollGuard(commandEvent: string, replyEvent: string) {
  const KEY = Symbol.for('scanweb.pageScrollGuard');
  const holder = window as unknown as Record<symbol, boolean | undefined>;
  if (holder[KEY]) return { installed: true, reused: true };
  const proto = Element.prototype;
  const topDescriptor = Object.getOwnPropertyDescriptor(proto, 'scrollTop');
  if (!topDescriptor?.get || !topDescriptor.set) return { installed: false, reused: false };
  Object.defineProperty(window, KEY, { value: true, configurable: true });
  const getTop = topDescriptor.get;
  const setTop = topDescriptor.set;
  type Api = 'scrollTop' | 'scrollTo' | 'scroll' | 'scrollBy' | 'scrollIntoView';
  type Mode = 'observe' | 'block';
  type Write = {
    ms: number;
    api: Api;
    fromTop: number;
    toTop: number | null;
    toMaxTop: boolean;
    preservesView: boolean;
    blocked: boolean;
    frames: string[];
  };
  const methods = ['scrollTo', 'scroll', 'scrollBy'] as const;
  const installed = new Map<string, PropertyDescriptor>();
  const shadow = (el: Element, name: string, descriptor: PropertyDescriptor) => {
    Object.defineProperty(el, name, descriptor);
    installed.set(name, descriptor);
  };
  const natives: Partial<Record<(typeof methods)[number], (...args: unknown[]) => void>> = {};
  for (const name of methods) {
    const value = (proto as unknown as Record<string, unknown>)[name];
    if (typeof value === 'function') natives[name] = value as (...args: unknown[]) => void;
  }
  const MAX_PENDING = 40;
  const VIEW_PX = 1;
  let target: Element | null = null;
  let mode: Mode = 'observe';
  let armedAt = 0;
  let leaseMs = 0;
  let lastCommandAt = 0;
  let leaseTimer: ReturnType<typeof setInterval> | null = null;
  let total = 0;
  let blocked = 0;
  let dropped = 0;
  let pending: Write[] = [];
  let anchor: { nodes: Element[]; offsets: number[] } | null = null;
  let nativeIntoView: ((...args: unknown[]) => void) | null = null;
  let patchedIntoView: unknown = null;
  let warned = false;

  const round1 = (n: number) => Math.round(n * 10) / 10;
  const warn = (error: unknown) => {
    if (warned) return;
    warned = true;
    console.warn('ScanWeb page scroll guard:', error);
  };
  const maxTopOf = (el: Element) => Math.max(0, el.scrollHeight - el.clientHeight);
  const clamp = (el: Element, value: number) =>
    Math.min(maxTopOf(el), Math.max(0, Number.isFinite(value) ? value : 0));

  /** Elements crossing the middle line of the scroller, from the outermost to the innermost. */
  const chainAtMiddle = (el: Element) => {
    const box = el.getBoundingClientRect();
    const y = box.top + el.clientTop + el.clientHeight / 2;
    const nodes: Element[] = [];
    let parent: Element = el;
    for (let depth = 0; depth < 16; depth++) {
      let next: Element | null = null;
      for (const child of Array.from(parent.children)) {
        const r = child.getBoundingClientRect();
        if (r.height > 0 && r.top <= y && r.bottom > y) {
          next = child;
          break;
        }
      }
      if (!next) break;
      nodes.push(next);
      parent = next;
    }
    return nodes;
  };
  const offsetOf = (el: Element, node: Element) =>
    node.getBoundingClientRect().top - el.getBoundingClientRect().top;
  const rememberView = () => {
    if (!target) return;
    const nodes = chainAtMiddle(target);
    anchor = { nodes, offsets: nodes.map((node) => offsetOf(target as Element, node)) };
  };
  /**
   * The innermost element of the remembered chain that is still in the scroller and smaller
   * than the content (a wrapper around all content does not move with content above the view).
   */
  const preservesView = (el: Element, fromTop: number, toTop: number | null) => {
    if (toTop === null || !anchor) return false;
    for (let i = anchor.nodes.length - 1; i >= 0; i--) {
      const node = anchor.nodes[i]!;
      if (!node.isConnected || !el.contains(node)) continue;
      if (node.getBoundingClientRect().height >= el.scrollHeight * 0.9) break;
      const offsetAfter = offsetOf(el, node) - (toTop - fromTop);
      return Math.abs(offsetAfter - anchor.offsets[i]!) <= VIEW_PX;
    }
    return false;
  };
  const framesOf = () => {
    const out: string[] = [];
    const lines = String(new Error().stack ?? '').split('\n');
    for (const line of lines) {
      const match = /\/([\w.-]{1,96}\.m?js)(?:\?[^\s:)]*)?:(\d{1,7}):(\d{1,7})/.exec(line);
      if (match) out.push(`${match[1]}:${match[2]}:${match[3]}`);
      if (out.length >= 3) break;
    }
    return out;
  };

  /** Applies or drops one page write of the guarded scroller and records it. */
  const guardWrite = (el: Element, api: Api, toTop: number | null, apply: () => void) => {
    let fromTop: number;
    let write: Write;
    try {
      fromTop = getTop.call(el) as number;
      if (toTop !== null && Math.abs(toTop - fromTop) <= 0.5) {
        apply();
        return;
      }
      const keeps = preservesView(el, fromTop, toTop);
      const drop = mode === 'block' && !keeps;
      write = {
        ms: Math.round(performance.now() - armedAt),
        api,
        fromTop: round1(fromTop),
        toTop: toTop === null ? null : round1(toTop),
        toMaxTop: toTop !== null && toTop >= maxTopOf(el) - 1,
        preservesView: keeps,
        blocked: drop,
        frames: framesOf(),
      };
    } catch (error) {
      warn(error);
      apply();
      return;
    }
    total++;
    if (write.blocked) blocked++;
    if (pending.length < MAX_PENDING) pending.push(write);
    else dropped++;
    if (!write.blocked) apply();
  };

  const verticalTarget = (el: Element, args: unknown[], relative: boolean) => {
    const current = getTop.call(el) as number;
    const [first, second] = args;
    let value: number | undefined;
    if (first !== null && typeof first === 'object') {
      const top = (first as { top?: unknown }).top;
      value = top === undefined ? undefined : Number(top);
    } else if (args.length >= 2) {
      value = Number(second);
    }
    if (value === undefined) return current;
    return clamp(el, relative ? current + value : value);
  };

  const onScroll = () => rememberView();

  const arm = (el: Element) => {
    target = el;
    armedAt = performance.now();
    shadow(el, 'scrollTop', {
      configurable: true,
      enumerable: false,
      get(this: Element) {
        return getTop.call(this);
      },
      set(this: Element, value: number) {
        guardWrite(this, 'scrollTop', clamp(this, Number(value)), () => setTop.call(this, value));
      },
    });
    for (const name of methods) {
      const native = natives[name];
      if (!native) continue;
      shadow(el, name, {
        configurable: true,
        enumerable: false,
        writable: true,
        value(this: Element, ...args: unknown[]) {
          guardWrite(this, name, verticalTarget(this, args, name === 'scrollBy'), () =>
            native.apply(this, args),
          );
        },
      });
    }
    const intoView = proto.scrollIntoView as unknown;
    if (typeof intoView === 'function') {
      nativeIntoView = intoView as (...args: unknown[]) => void;
      const original = nativeIntoView;
      const patched = function (this: Element, ...args: unknown[]) {
        const guarded = target;
        if (guarded && this !== guarded && guarded.contains(this)) {
          guardWrite(guarded, 'scrollIntoView', null, () => original.apply(this, args));
        } else {
          original.apply(this, args);
        }
      };
      patchedIntoView = patched;
      proto.scrollIntoView = patched as typeof proto.scrollIntoView;
    }
    el.addEventListener('scroll', onScroll, { passive: true });
    rememberView();
    leaseTimer = setInterval(() => {
      if (performance.now() - lastCommandAt > leaseMs) disarm();
    }, 1000);
  };

  const disarm = () => {
    const el = target;
    if (!el) return;
    target = null;
    anchor = null;
    if (leaseTimer !== null) clearInterval(leaseTimer);
    leaseTimer = null;
    el.removeEventListener('scroll', onScroll);
    for (const [name, descriptor] of installed) {
      const current = Object.getOwnPropertyDescriptor(el, name);
      if (
        current?.configurable &&
        current.value === descriptor.value &&
        current.get === descriptor.get &&
        current.set === descriptor.set
      ) {
        Reflect.deleteProperty(el, name);
      }
    }
    installed.clear();
    // A page that replaced scrollIntoView meanwhile keeps its own version.
    if (nativeIntoView && proto.scrollIntoView === patchedIntoView) {
      proto.scrollIntoView = nativeIntoView as typeof proto.scrollIntoView;
    }
    nativeIntoView = null;
    patchedIntoView = null;
  };

  const reply = (carryWrites: boolean) => {
    const writes = carryWrites ? pending : [];
    if (carryWrites) pending = [];
    return {
      armed: target !== null,
      mode: target ? mode : null,
      total,
      blocked,
      dropped,
      writes,
    };
  };

  window.addEventListener(
    commandEvent,
    (event) => {
      const el = event.target;
      if (!(el instanceof Element)) return;
      event.stopImmediatePropagation();
      let answer: ReturnType<typeof reply> | { error: string };
      try {
        const command = JSON.parse(String((event as CustomEvent).detail)) as {
          op?: unknown;
          mode?: unknown;
          leaseMs?: unknown;
        };
        lastCommandAt = performance.now();
        if (command.op === 'arm') {
          if (target !== el) {
            if (
              !Object.isExtensible(el) ||
              ['scrollTop', ...methods].some((name) => Object.hasOwn(el, name))
            ) {
              throw new Error('scroller already owns a scroll API');
            }
            disarm();
            total = 0;
            blocked = 0;
            dropped = 0;
            pending = [];
            mode = command.mode === 'block' ? 'block' : 'observe';
            leaseMs = Math.min(120_000, Math.max(5_000, Number(command.leaseMs) || 45_000));
            arm(el);
          }
          answer = reply(false);
        } else if (command.op === 'mode' && target === el) {
          mode = command.mode === 'block' ? 'block' : 'observe';
          rememberView();
          answer = reply(false);
        } else if (command.op === 'take' && target === el) {
          answer = reply(true);
        } else if (command.op === 'disarm' && target === el) {
          const last = reply(true);
          disarm();
          answer = { ...last, armed: false, mode: null };
        } else {
          answer = { error: 'not_armed_here' };
        }
      } catch (error) {
        if (target === el && leaseTimer === null) disarm();
        warn(error);
        answer = { error: 'bad_command' };
      }
      el.dispatchEvent(new CustomEvent(replyEvent, { detail: JSON.stringify(answer) }));
    },
    true,
  );
  return { installed: true, reused: false };
}
