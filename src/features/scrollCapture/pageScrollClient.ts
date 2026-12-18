import {
  PAGE_SCROLL_COMMAND,
  PAGE_SCROLL_REPLY,
  type PageScrollApi,
  type PageScrollCommand,
  type PageScrollMode,
  type PageScrollReply,
  type PageWrite,
} from './pageScrollGuard';

// Agent side (isolated world) of the page scroll guard: commands, the checked replies and the
// summary of one capture session for the report. The page can dispatch the same events, so a
// reply is only data: it is checked field by field and kept small.

const APIS: readonly PageScrollApi[] = [
  'scrollTop',
  'scrollTo',
  'scroll',
  'scrollBy',
  'scrollIntoView',
];
const MAX_WRITES = 40;
const MAX_SAMPLES = 20;
const FRAME = /^[\w.-]{1,96}\.m?js:\d{1,7}:\d{1,7}$/;

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function readWrite(value: unknown): PageWrite | null {
  if (!value || typeof value !== 'object') return null;
  const w = value as Record<string, unknown>;
  if (!isNumber(w.ms) || !isNumber(w.fromTop)) return null;
  if (!APIS.includes(w.api as PageScrollApi)) return null;
  if (w.toTop !== null && !isNumber(w.toTop)) return null;
  for (const key of ['toMaxTop', 'preservesView', 'blocked'] as const) {
    if (typeof w[key] !== 'boolean') return null;
  }
  const frames = Array.isArray(w.frames)
    ? w.frames.filter((f): f is string => typeof f === 'string' && FRAME.test(f)).slice(0, 3)
    : [];
  return {
    ms: w.ms,
    api: w.api as PageScrollApi,
    fromTop: w.fromTop,
    toTop: w.toTop as number | null,
    toMaxTop: w.toMaxTop as boolean,
    preservesView: w.preservesView as boolean,
    blocked: w.blocked as boolean,
    frames,
  };
}

/** Parses the `detail` of a guard reply; anything malformed or an error answer gives null. */
export function readPageScrollReply(detail: unknown): PageScrollReply | null {
  if (typeof detail !== 'string') return null;
  let value: unknown;
  try {
    value = JSON.parse(detail);
  } catch (error) {
    // A reply that is not JSON is not from the guard; the caller treats it as no answer.
    console.warn('ScanWeb: unreadable page scroll reply', error);
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const r = value as Record<string, unknown>;
  if (typeof r.armed !== 'boolean') return null;
  if (r.mode !== null && r.mode !== 'observe' && r.mode !== 'block') return null;
  if (!isCount(r.total) || !isCount(r.blocked) || !isCount(r.dropped)) return null;
  if (!Array.isArray(r.writes)) return null;
  const writes: PageWrite[] = [];
  for (const item of r.writes.slice(0, MAX_WRITES)) {
    const write = readWrite(item);
    if (!write) return null;
    writes.push(write);
  }
  return {
    armed: r.armed,
    mode: r.mode as PageScrollMode | null,
    total: r.total,
    blocked: r.blocked,
    dropped: r.dropped,
    writes,
  };
}

export type PageScrollClient = ReturnType<typeof createPageScrollClient>;

/** Sends commands to the guard through DOM events on the scroller; null means no valid answer. */
export function createPageScrollClient(
  el: Element,
  leaseMs = 45_000,
  commandEvent = PAGE_SCROLL_COMMAND,
  replyEvent = PAGE_SCROLL_REPLY,
) {
  const call = (command: PageScrollCommand) => {
    let reply: PageScrollReply | null = null;
    const onReply = (event: Event) => {
      reply = readPageScrollReply((event as CustomEvent).detail);
    };
    el.addEventListener(replyEvent, onReply);
    try {
      // The guard answers synchronously from its listener.
      el.dispatchEvent(new CustomEvent(commandEvent, { detail: JSON.stringify(command) }));
    } finally {
      el.removeEventListener(replyEvent, onReply);
    }
    return reply as PageScrollReply | null;
  };
  return {
    arm: (mode: PageScrollMode) => call({ op: 'arm', mode, leaseMs }),
    setMode: (mode: PageScrollMode) => call({ op: 'mode', mode }),
    take: () => call({ op: 'take' }),
    disarm: () => call({ op: 'disarm' }),
  };
}

export type PageScrollSummary = {
  /** The guard answered in this session. */
  installed: boolean;
  mode: PageScrollMode | null;
  /** Top seek attempt after which page writes that change the view were held. */
  engagedAtAttempt: number | null;
  total: number;
  blocked: number;
  dropped: number;
  toMaxTop: number;
  preservesView: number;
  byApi: Partial<Record<PageScrollApi, number>>;
  samples: PageWrite[];
};

/** Sums the guard replies of one capture session. */
export function createPageScrollLog() {
  let installed = false;
  let mode: PageScrollMode | null = null;
  let engagedAtAttempt: number | null = null;
  let total = 0;
  let blocked = 0;
  let dropped = 0;
  let toMaxTop = 0;
  let preservesView = 0;
  const byApi: Partial<Record<PageScrollApi, number>> = {};
  const samples: PageWrite[] = [];
  return {
    add(reply: PageScrollReply | null) {
      if (!reply) return;
      installed = true;
      mode = reply.mode;
      total = Math.max(total, reply.total);
      blocked = Math.max(blocked, reply.blocked);
      dropped = Math.max(dropped, reply.dropped);
      for (const write of reply.writes) {
        byApi[write.api] = (byApi[write.api] ?? 0) + 1;
        if (write.toMaxTop) toMaxTop++;
        if (write.preservesView) preservesView++;
        if (samples.length < MAX_SAMPLES) samples.push(write);
      }
    },
    engaged(attempt: number) {
      engagedAtAttempt ??= attempt;
    },
    summary(): PageScrollSummary {
      return {
        installed,
        mode,
        engagedAtAttempt,
        total,
        blocked,
        dropped,
        toMaxTop,
        preservesView,
        byApi: { ...byApi },
        samples: samples.slice(),
      };
    },
  };
}
