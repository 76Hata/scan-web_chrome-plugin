import { isPinned, type ViewRect } from './locate';

// Snapshot of the visible position of a scroller and its restoration. The restore fingerprints
// (tag, text length and a 32-bit FNV-1a hash of the normalized text) stay in page memory so the
// same content can be found after its element is recreated; they are never returned to the
// caller. The returned report holds positions, counts and reason codes only.

export type RestorePosition = {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  bottomGap: number;
  atBottom: boolean;
};

export type AnchorReport = {
  /** Text elements recorded from the visible band at the snapshot. */
  captured: number;
  /** The snapshot also has a block anchor (a conversation turn or the element at the centre). */
  block: boolean;
  /** Recorded text elements still attached with the same content at restore time. */
  attached: number;
  /** Recorded text elements still attached but now showing other content. */
  changed: number;
  /** Recorded text elements found again by content after their element was replaced. */
  refound: number;
  /** Recorded text elements measured after the alignment, and those within 1px of their place. */
  checked: number;
  agreeing: number;
  maxErrorPx: number | null;
};

export type Restoration = {
  method: string;
  errorPx: number | null;
  restored: boolean;
  passes?: number;
  searchedPositions?: number;
  /** Reason code when the view could not be confirmed; null when restored. */
  failureReason?: string | null;
  original?: RestorePosition;
  final?: RestorePosition;
  /** Final minus original scrollTop (CSS px), independent of whether content was restored. */
  numericDeltaPx?: number;
  anchors?: AnchorReport;
  /** Error of the aligned anchor after each alignment pass (CSS px). */
  passErrorsPx?: number[];
  blocksAtSnapshot?: number;
  blocksAtRestore?: number;
};

export const textOf = (el: Element) => (el.textContent ?? '').replace(/\s+/g, ' ').trim();

export const hashText = (text: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
};

const round1 = (n: number) => Math.round(n * 10) / 10;
const MIN_TEXT = 8;
const MAX_CONTENT_ANCHORS = 3;
/** Points of the band (x, y fractions) probed for text elements, nearest to the centre first. */
const CONTENT_POINTS: Array<[number, number]> = [
  [0.5, 0.5],
  [0.35, 0.5],
  [0.65, 0.5],
  [0.5, 0.3],
  [0.35, 0.3],
  [0.65, 0.3],
  [0.5, 0.7],
  [0.35, 0.7],
  [0.65, 0.7],
  [0.5, 0.15],
  [0.5, 0.85],
];

type Fingerprint = { tag: string; length: number; hash: number };

type ContentAnchor = Fingerprint & {
  el: Element;
  /** Viewport distance from the reference top at the snapshot (CSS px). */
  offset: number;
  /** Whether this fingerprint identified one element at the snapshot. */
  unique: boolean;
};

const positionOf = (sc: HTMLElement): RestorePosition => {
  const bottomGap = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
  return {
    scrollTop: round1(sc.scrollTop),
    scrollHeight: sc.scrollHeight,
    clientHeight: sc.clientHeight,
    bottomGap: round1(bottomGap),
    atBottom: bottomGap < 4,
  };
};

const fingerprintOf = (el: Element): Fingerprint => {
  const text = textOf(el);
  return { tag: el.tagName, length: text.length, hash: hashText(text) };
};

const hasContent = (fp: Fingerprint, el: Element) => {
  const text = textOf(el);
  return text.length === fp.length && hashText(text) === fp.hash;
};

const sameContentElements = (sc: HTMLElement, fp: Fingerprint) =>
  Array.from(sc.getElementsByTagName(fp.tag)).filter((el) => hasContent(fp, el));

const underPinned = (el: Element, sc: HTMLElement) => {
  for (let node: Element | null = el; node && node !== sc; node = node.parentElement) {
    if (isPinned(node)) return true;
  }
  return false;
};

/**
 * Text elements shown in the band: from the topmost element at each probe point, the nearest
 * ancestor with enough text, as long as it is not taller than the scroller viewport.
 */
function captureContentAnchors(sc: HTMLElement, view: ViewRect, refTop: number, refBottom: number) {
  const anchors: ContentAnchor[] = [];
  const seen = new Set<Element>();
  const width = view.right - view.left;
  const record = (el: Element, uniqueOnly = false) => {
    if (seen.has(el)) return;
    seen.add(el);
    const rect = el.getBoundingClientRect();
    if (rect.height === 0 || rect.bottom <= refTop || rect.top >= refBottom) return;
    const fp = fingerprintOf(el);
    const unique = sameContentElements(sc, fp).length === 1;
    if (uniqueOnly && !unique) return;
    anchors.push({
      ...fp,
      el,
      offset: rect.top - refTop,
      unique,
    });
  };
  for (const [fx, fy] of CONTENT_POINTS) {
    if (anchors.length >= MAX_CONTENT_ANCHORS) break;
    const hit = document
      .elementsFromPoint(view.left + width * fx, refTop + (refBottom - refTop) * fy)
      .find((el) => el !== sc && sc.contains(el) && !underPinned(el, sc));
    let block: Element | null = null;
    for (let node = hit ?? null; node && node !== sc; node = node.parentElement) {
      if (node.getBoundingClientRect().height > sc.clientHeight) break;
      if (textOf(node).length >= MIN_TEXT) {
        block = node;
        break;
      }
    }
    if (block) record(block);
  }
  if (anchors.length) return anchors;

  // Short lines and narrow columns can lie between every probe point.
  for (const el of sc.getElementsByTagName('*')) {
    if (anchors.length >= MAX_CONTENT_ANCHORS) break;
    if (
      !Array.from(el.childNodes).some(
        (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim() !== '',
      )
    )
      continue;
    const rect = el.getBoundingClientRect();
    const left = Math.max(view.left, rect.left);
    const right = Math.min(view.right, rect.right);
    const top = Math.max(refTop, rect.top);
    const bottom = Math.min(refBottom, rect.bottom);
    if (right <= left || bottom <= top || underPinned(el, sc)) continue;
    if (textOf(el).length < MIN_TEXT) continue;
    const hit = document.elementsFromPoint((left + right) / 2, (top + bottom) / 2)[0];
    if (hit && el.contains(hit)) record(el, true);
  }
  return anchors;
}

type SnapshotOptions = {
  scroller: HTMLElement;
  view: ViewRect;
  /** Viewport rows that define "the original position" (the band, or the visible scroller). */
  refTop: number;
  refBottom: number;
  /** Conversation blocks, used as anchors when no text element of the band can be used. */
  blocks?: () => Element[];
  /** Stable key of a block (marker id or content offset); empty when none. */
  keyOf?: (el: Element) => string;
};

export type ViewSnapshot = ReturnType<typeof snapshotView>;

export function snapshotView({
  scroller: sc,
  view,
  refTop,
  refBottom,
  blocks = () => [],
  keyOf = () => '',
}: SnapshotOptions) {
  const original = positionOf(sc);
  const viewWidth = view.right - view.left;
  const blockList = blocks();
  const picked =
    blockList.find((t) => {
      const rect = t.getBoundingClientRect();
      return rect.bottom > refTop && rect.top < refBottom;
    }) ??
    document
      .elementsFromPoint(view.left + viewWidth / 2, refTop + (refBottom - refTop) / 2)
      .find((el) => {
        if (el === sc || !sc.contains(el) || underPinned(el, sc)) return false;
        const rect = el.getBoundingClientRect();
        return rect.height > 0 && rect.height <= sc.clientHeight;
      }) ??
    null;
  // A short anchor (an icon, a line break) is replaced by its nearest ancestor with enough text.
  let anchor: Element | null = null;
  for (let node = picked; node && node !== sc && sc.contains(node); node = node.parentElement) {
    if (keyOf(node) || textOf(node).length >= MIN_TEXT) {
      anchor = node;
      break;
    }
  }
  const anchorText = anchor ? textOf(anchor) : '';
  return {
    sc,
    view,
    refTop,
    refBottom,
    original,
    startTop: sc.scrollTop,
    startHeight: sc.scrollHeight,
    startBottomGap: sc.scrollHeight - sc.scrollTop - sc.clientHeight,
    startAtBottom: original.atBottom,
    blocksAtSnapshot: blockList.length,
    content: original.atBottom ? [] : captureContentAnchors(sc, view, refTop, refBottom),
    anchor,
    offset: anchor ? anchor.getBoundingClientRect().top - refTop : 0,
    key: anchor ? keyOf(anchor) : '',
    fingerprint:
      anchor && anchorText.length >= MIN_TEXT
        ? { tag: anchor.tagName, length: anchorText.length, hash: hashText(anchorText) }
        : null,
  };
}

type RestoreDeps = {
  move: (top: number) => void;
  settle: () => Promise<unknown>;
  blocks?: () => Element[];
  keyOf?: (el: Element) => string;
  /** Method reported when the anchor is found again by its key. */
  keyMethod?: string;
};

type AlignTarget = { el: Element; offset: number; refind: () => Element | undefined };

/**
 * Moves the scroller so `target` sits at its original offset from the reference top. Alignment is
 * repeated up to three times because layout can still move after a correction (late images,
 * deferred rendering).
 */
async function align(
  sc: HTMLElement,
  refTop: number,
  target: AlignTarget,
  move: (top: number) => void,
  settle: () => Promise<unknown>,
  isSame: (el: Element) => boolean,
) {
  const errors: number[] = [];
  let el: Element | undefined = target.el;
  let err: number | null = null;
  let passes = 0;
  for (passes = 1; passes <= 3; passes++) {
    if (!el?.isConnected || !sc.contains(el) || !isSame(el)) el = target.refind();
    if (!el?.isConnected || !sc.contains(el)) {
      err = null;
      break;
    }
    move(sc.scrollTop + el.getBoundingClientRect().top - refTop - target.offset);
    await settle();
    if (!el.isConnected || !sc.contains(el) || !isSame(el)) el = target.refind();
    err =
      el && sc.contains(el) && isSame(el)
        ? el.getBoundingClientRect().top - refTop - target.offset
        : null;
    if (err !== null) errors.push(round1(err));
    if (err !== null && Math.abs(err) <= 1) break;
  }
  return { el, err, passes: Math.min(passes, 3), errors };
}

/**
 * Restores the snapshot. A view that started at the end keeps its gap from the end. Otherwise the
 * text elements recorded from the band are aligned first (the same element, or the element with
 * the same content), then the block anchor (the same element, the block with the same key, or the
 * same content searched near the original offset), and finally the numeric position.
 */
export async function restoreView(
  snap: ViewSnapshot,
  { move, settle, blocks = () => [], keyOf = () => '', keyMethod = 'anchor' }: RestoreDeps,
): Promise<Restoration> {
  const { sc, refTop } = snap;
  const stats: AnchorReport = {
    captured: snap.content.length,
    block: snap.anchor !== null,
    attached: 0,
    changed: 0,
    refound: 0,
    checked: 0,
    agreeing: 0,
    maxErrorPx: null,
  };
  // A recreated element is identifiable only when its content was and remains unique.
  const locate = (a: ContentAnchor) => {
    if (a.el.isConnected && sc.contains(a.el) && hasContent(a, a.el)) return a.el;
    if (!a.unique) return undefined;
    const same = sameContentElements(sc, a);
    return same.length === 1 ? same[0] : undefined;
  };

  let result: Omit<Restoration, 'original' | 'final' | 'anchors'>;
  if (snap.startAtBottom) {
    move(sc.scrollHeight - sc.clientHeight - snap.startBottomGap);
    await settle();
    const err = sc.scrollHeight - sc.scrollTop - sc.clientHeight - snap.startBottomGap;
    result = {
      method: 'bottom',
      errorPx: round1(err),
      restored: Math.abs(err) <= 1,
      passes: 0,
      searchedPositions: 0,
      failureReason: Math.abs(err) <= 1 ? null : 'bottom_gap_changed',
    };
  } else {
    let primary: { anchor: ContentAnchor; el: Element } | null = null;
    for (let round = 0; round < 2 && !primary && snap.content.length; round++) {
      // Content that is not mounted may appear once the original position is shown again.
      if (round === 1) {
        move(snap.startTop);
        await settle();
      }
      for (const anchor of snap.content) {
        const el = locate(anchor);
        if (el) {
          primary = { anchor, el };
          break;
        }
      }
    }
    if (primary) {
      const { anchor } = primary;
      const attached = primary.el === anchor.el;
      const aligned = await align(
        sc,
        refTop,
        { el: primary.el, offset: anchor.offset, refind: () => locate(anchor) },
        move,
        settle,
        (el) => hasContent(anchor, el),
      );
      const restored = aligned.err !== null && Math.abs(aligned.err) <= 1;
      result = {
        method: attached ? 'content_anchor' : 'content_fingerprint',
        errorPx: aligned.err === null ? null : round1(aligned.err),
        restored,
        passes: aligned.passes,
        searchedPositions: 0,
        passErrorsPx: aligned.errors,
        failureReason: restored
          ? null
          : aligned.err === null
            ? 'anchor_lost_during_alignment'
            : 'alignment_not_converged',
      };
    } else {
      result = await restoreByBlock(snap, { move, settle, blocks, keyOf, keyMethod });
    }
  }

  // Every recorded text element is looked up and measured at the final position.
  for (const anchor of snap.content) {
    const attached = anchor.el.isConnected && sc.contains(anchor.el);
    const same = attached && hasContent(anchor, anchor.el);
    if (same) stats.attached += 1;
    else if (attached) stats.changed += 1;
    const el = locate(anchor);
    if (!el) continue;
    if (!same) stats.refound += 1;
    const err = el.getBoundingClientRect().top - refTop - anchor.offset;
    stats.checked += 1;
    if (Math.abs(err) <= 1) stats.agreeing += 1;
    stats.maxErrorPx = Math.max(stats.maxErrorPx ?? 0, round1(Math.abs(err)));
  }
  return {
    ...result,
    original: snap.original,
    final: positionOf(sc),
    numericDeltaPx: round1(sc.scrollTop - snap.startTop),
    anchors: stats,
    blocksAtSnapshot: snap.blocksAtSnapshot,
    blocksAtRestore: blocks().length,
  };
}

/** Block anchor, block key, nearby content search and finally the numeric position. */
async function restoreByBlock(
  snap: ViewSnapshot,
  { move, settle, blocks, keyOf, keyMethod }: Required<RestoreDeps>,
) {
  const { sc, view, refTop, refBottom, fingerprint, offset } = snap;
  const viewHeight = view.bottom - view.top;
  const sameContent = (el: Element) => {
    if (!fingerprint) return snap.key !== '' && keyOf(el) === snap.key;
    return hasContent(fingerprint, el);
  };
  // Among mounted elements with the same content, the one closest to the original screen
  // position is taken, so repeated text resolves to the nearest copy.
  const findByFingerprint = () => {
    if (!fingerprint) return undefined;
    const lo = view.top - viewHeight * 2;
    const hi = view.bottom + viewHeight * 2;
    let found: { el: Element; distance: number } | undefined;
    for (const el of Array.from(sc.getElementsByTagName(fingerprint.tag))) {
      const r = el.getBoundingClientRect();
      if (r.height === 0 || r.bottom < lo || r.top > hi || !sameContent(el)) continue;
      const distance = Math.abs(r.top - refTop - offset);
      if (!found || distance < found.distance) found = { el, distance };
    }
    return found?.el;
  };
  const byKey = () =>
    snap.key
      ? blocks().find((block) => keyOf(block) === snap.key && sameContent(block))
      : undefined;
  let method = 'numeric';
  let searched = 0;
  // A recycled element that now shows other content is not the original anchor.
  let anchor =
    snap.anchor?.isConnected && sc.contains(snap.anchor) && sameContent(snap.anchor)
      ? snap.anchor
      : undefined;
  if (anchor) method = 'anchor';
  else {
    move(snap.startTop);
    await settle();
    anchor = byKey();
    if (anchor) method = keyMethod;
  }
  // The element was recreated: look for the same content near the original offset,
  // alternating above and below in steps of the band height.
  const stride = Math.max(1, (refBottom - refTop) * 0.8);
  for (let k = 0; !anchor && fingerprint && k <= 16; k++) {
    if (k > 0) {
      move(snap.startTop + (k % 2 ? -1 : 1) * Math.ceil(k / 2) * stride);
      await settle();
      searched += 1;
    }
    anchor = findByFingerprint();
    if (anchor) method = 'content_fingerprint';
  }
  if (!anchor && searched > 0) move(snap.startTop);
  if (anchor) {
    const aligned = await align(
      sc,
      refTop,
      {
        el: anchor,
        offset,
        refind: () => {
          const el = byKey() ?? findByFingerprint();
          if (el) method = snap.key && keyOf(el) === snap.key ? keyMethod : 'content_fingerprint';
          return el;
        },
      },
      move,
      settle,
      sameContent,
    );
    const restored = aligned.err !== null && Math.abs(aligned.err) <= 1;
    return {
      method,
      errorPx: aligned.err === null ? null : round1(aligned.err),
      restored,
      passes: aligned.passes,
      searchedPositions: searched,
      passErrorsPx: aligned.errors,
      failureReason: restored
        ? null
        : aligned.err === null
          ? 'anchor_lost_during_alignment'
          : 'alignment_not_converged',
    };
  }
  await settle();
  // Without an anchor the numeric position is checked only while the content height is unchanged.
  const comparable =
    !snap.anchor &&
    snap.content.length === 0 &&
    sc.scrollHeight === snap.startHeight &&
    sc.clientHeight === snap.original.clientHeight;
  const err = sc.scrollTop - snap.startTop;
  const restored = comparable && Math.abs(err) <= 1;
  return {
    method,
    errorPx: comparable ? round1(err) : null,
    restored,
    passes: 0,
    searchedPositions: searched,
    failureReason: restored
      ? null
      : snap.anchor || snap.content.length
        ? 'anchor_not_found'
        : !comparable
          ? 'no_anchor_height_changed'
          : 'numeric_position_differs',
  };
}
