"""Top seek E2E on long conversations whose turns are rendered late.

Cases (served at https://chatgpt.com/c/<case>):
  jump-anchor  About 78,000px of turns, opened at the bottom. Turns far from the view are
               placeholders of an estimated height and are rendered 60ms after a scroll, one turn
               every 70ms (DOM changes and size changes). The page keeps its own reading anchor
               (overflow-anchor: none): a scroll of up to three viewport heights moves the anchor,
               a longer one leaves it in place, and once the queued turns are rendered the page
               scrolls back to that anchor. A direct jump to the top is therefore pushed back to
               the old reading position about half a second later, while shorter moves stay.
  cv-long      About 30,000px of turns with content-visibility: auto and browser scroll
               anchoring, opened at the bottom. Heights change while the view moves; the page
               never writes the scroll position.
  follow-bottom
               The scroll model of the ChatGPT thread (production bundle of 2026-12-12): opened at
               the end, the thread follows the end. Only a wheel, key or touch gesture away from
               the end releases it; a scroll by a script does not. While it follows, a size
               change of the transcript makes the page write the position of the end
               (`scrollTo({ top: scrollHeight - clientHeight })`). The geometry and the delay
               replay the real v5 record (fixtures/top-rebound-records.json): the scroller opens at
               75,586px, the oldest turn renders 0.68s after the view reaches it, the document
               shrinks by 4,591px and the page writes 70,994.7px (the new end). Every rendered
               turn grows for 300ms (late media), so moves in steps change sizes too.
  follow-bottom-released
               The same page after a wheel gesture upwards, as a user scroll before the capture.

Usage: python tests/manual/scroll_top_seek_e2e.py [--build DIR] [--expect fixed|v7|v5] [cases...]
--expect v7 checks the failure of agent v6 (ScanWeb v6 and v7) on follow-bottom, --expect v5
(or --baseline) the failure of agent v5; without it the current behavior is checked.
"""

import argparse
import json
import shutil
import tempfile
from hashlib import sha256
from pathlib import Path

from PIL import Image
from scroll_export_assertions import assert_merged_equals_split, png_size, split_merged
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[2]
RECORDS = json.loads((Path(__file__).parent / "fixtures" / "top-rebound-records.json").read_text())
SAVE_DIR = None
HTML = """<!doctype html><style>
body{margin:0}
main{position:relative;height:100vh;overflow:auto;overflow-anchor:none}
section{display:block;position:relative}
section.ph{background:repeating-linear-gradient(0deg,#999 0 3px,#eee 3px 6px)}
main.cv{overflow-anchor:auto}
main.cv section{content-visibility:auto;contain-intrinsic-size:auto 330px}
canvas{display:block;width:100%}
.meta{position:absolute;left:0;top:0;width:1px;height:1px;overflow:hidden;opacity:0}
</style><main></main><script>
const kind = location.pathname.split('/').pop();
const sc = document.querySelector('main');
const N = kind === 'jump-anchor' ? 260 : 100;
const EST = 330;
const real = (i) => 180 + ((i * 7919) % 241);
const offs = [];
let acc = 0;
for (let i = 0; i < N; i++) { offs.push(acc); acc += real(i); }
window.__total = acc;
window.__log = [];
const turns = [];
function paint(el, i) {
  const h = real(i);
  const cv = document.createElement('canvas');
  cv.width = 1; cv.height = h; cv.style.height = h + 'px';
  const ctx = cv.getContext('2d');
  for (let r = 0; r < h; r++) {
    const n = offs[i] + r;
    ctx.fillStyle = 'rgb(' + ((n * n * 17 + n * 43) % 251) + ',50,160)';
    ctx.fillRect(0, r, 1, 1);
  }
  el.replaceChildren(cv);
  for (let k = 0; k < 12; k++) {
    const m = document.createElement('span');
    m.className = 'meta';
    m.textContent = 'PRIVATE_' + i + '_' + k;
    el.append(m);
  }
  el.style.height = '';
  el.classList.remove('ph');
}
for (let i = 0; i < N; i++) {
  const el = document.createElement('section');
  el.dataset.turn = '';
  el.dataset.turnId = 'PRIVATE_' + i;
  el.className = 'ph';
  el.style.height = EST + 'px';
  turns.push(el);
  sc.append(el);
}
if (kind === 'cv-long') {
  sc.classList.add('cv');
  turns.forEach((el, i) => paint(el, i));
  sc.scrollTop = sc.scrollHeight;
}
if (kind === 'jump-anchor') {
  const rendered = new Set();
  const queue = [];
  let timer = null;
  let anchor = null;
  let pageWriteTop = null;
  const ch = () => sc.clientHeight;
  const indexAt = (y) => {
    let lo = 0, hi = N - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (turns[mid].offsetTop <= y) lo = mid; else hi = mid - 1; }
    return lo;
  };
  const commit = () => {
    const y = sc.scrollTop, i = indexAt(y);
    anchor = { i, off: y - turns[i].offsetTop, at: y };
  };
  const schedule = () => {
    const y = sc.scrollTop, c = ch();
    const from = indexAt(Math.max(0, y - 0.5 * c));
    const to = indexAt(Math.min(sc.scrollHeight - 1, y + 1.5 * c));
    for (let i = from; i <= to; i++) if (!rendered.has(i) && !queue.includes(i)) queue.push(i);
    // Turns far from the view go back to placeholders that keep their measured height.
    const keepFrom = indexAt(Math.max(0, y - 4 * c));
    const keepTo = indexAt(Math.min(sc.scrollHeight - 1, y + 5 * c));
    for (const i of Array.from(rendered)) {
      if (i >= keepFrom && i <= keepTo) continue;
      rendered.delete(i);
      turns[i].replaceChildren();
      turns[i].className = 'ph';
      turns[i].style.height = real(i) + 'px';
    }
    if (queue.length && !timer) timer = setTimeout(tick, 60);
  };
  const tick = () => {
    timer = null;
    const i = queue.shift();
    if (i !== undefined && !rendered.has(i)) { rendered.add(i); paint(turns[i], i); }
    if (queue.length) { timer = setTimeout(tick, 70); return; }
    if (anchor) {
      const target = Math.min(sc.scrollHeight - ch(), turns[anchor.i].offsetTop + anchor.off);
      if (Math.abs(sc.scrollTop - target) > 0.5) {
        window.__log.push({ t: Math.round(performance.now()), kind: 'restore', from: Math.round(sc.scrollTop), to: Math.round(target) });
        pageWriteTop = target;
        sc.scrollTop = target;
      }
      anchor.at = sc.scrollTop;
    }
    schedule();
  };
  sc.addEventListener('scroll', () => {
    const y = sc.scrollTop;
    if (pageWriteTop !== null && Math.abs(y - pageWriteTop) <= 1) { pageWriteTop = null; schedule(); return; }
    pageWriteTop = null;
    if (!anchor || Math.abs(y - anchor.at) <= 3 * ch()) commit();
    else window.__log.push({ t: Math.round(performance.now()), kind: 'long_move', from: Math.round(anchor.at), to: Math.round(y) });
    schedule();
  });
  const bottomFirst = indexAt(Math.max(0, sc.scrollHeight - 3 * ch()));
  for (let i = bottomFirst; i < N; i++) { rendered.add(i); paint(turns[i], i); }
  sc.scrollTop = sc.scrollHeight;
  commit();
}
</script>"""


FOLLOW_HTML = """<!doctype html><style>
body{margin:0}
main{position:relative;height:100vh;overflow:auto;overflow-anchor:none}
section{display:block;position:relative}
section.ph{background:repeating-linear-gradient(0deg,#999 0 3px,#eee 3px 6px)}
canvas{display:block;width:100%}
.media{height:40px;background:#123}
.meta{position:absolute;left:0;top:0;width:1px;height:1px;overflow:hidden;opacity:0}
</style><main><div class="transcript"></div></main><script>
const R = __RECORD__;
const kind = location.pathname.split('/').pop();
const sc = document.querySelector('main');
const transcript = document.querySelector('.transcript');
const CH = sc.clientHeight;
// Real content height after the oldest turn rendered, and the overestimate of its placeholder.
const TOTAL = Math.round(R.reboundTop + CH);
const SHRINK = Math.round(R.startScrollTop + CH) - TOTAL;
const OLDEST_MS = R.reboundAfterMs - 20;
const heights = [];
for (let i = 0, acc = 0; acc < TOTAL; i++) {
  let h = 180 + ((i * 7919) % 241);
  if (TOTAL - acc - h < 180) h = TOTAL - acc;
  heights.push(h);
  acc += h;
}
const N = heights.length;
const offs = [];
for (let i = 0, acc = 0; i < N; i++) { offs.push(acc); acc += heights[i]; }
window.__total = TOTAL;
window.__log = [];
const log = (entry) => window.__log.push({ t: Math.round(performance.now()), ...entry });
const measured = new Set();
const rendered = new Set();
const turns = [];
const est = (i) => (i === 0 ? heights[0] + SHRINK : heights[i]);
function paint(el, i, late) {
  const h = heights[i];
  const cv = document.createElement('canvas');
  cv.width = 1; cv.height = h; cv.style.height = h + 'px';
  const ctx = cv.getContext('2d');
  for (let r = 0; r < h; r++) {
    const n = offs[i] + r;
    ctx.fillStyle = 'rgb(' + ((n * n * 17 + n * 43) % 251) + ',50,160)';
    ctx.fillRect(0, r, 1, 1);
  }
  el.replaceChildren(cv);
  for (let k = 0; k < 12; k++) {
    const m = document.createElement('span');
    m.className = 'meta';
    m.textContent = 'PRIVATE_' + i + '_' + k;
    el.append(m);
  }
  // Late media: a turn rendered while the view moves is taller for a moment. The oldest turn
  // (text from the history) has none, so the end after it renders is the recorded one.
  if (late && i !== 0) {
    const media = document.createElement('div');
    media.className = 'media';
    el.append(media);
    setTimeout(() => media.remove(), 300);
  }
  el.style.height = '';
  el.classList.remove('ph');
  rendered.add(i);
  measured.add(i);
}
function release(i) {
  rendered.delete(i);
  turns[i].replaceChildren();
  turns[i].className = 'ph';
  turns[i].style.height = heights[i] + 'px';
}
for (let i = 0; i < N; i++) {
  const el = document.createElement('section');
  el.dataset.turn = '';
  el.dataset.turnId = 'PRIVATE_' + i;
  el.className = 'ph';
  el.style.height = est(i) + 'px';
  turns.push(el);
  transcript.append(el);
}
const indexAt = (y) => {
  let lo = 0, hi = N - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (turns[mid].offsetTop <= y) lo = mid; else hi = mid - 1; }
  return lo;
};
const queue = new Set();
let timer = null;
function schedule() {
  const y = sc.scrollTop;
  const from = indexAt(Math.max(0, y - 0.5 * CH));
  const to = indexAt(Math.min(sc.scrollHeight - 1, y + 1.5 * CH));
  for (let i = from; i <= to; i++) if (!rendered.has(i)) queue.add(i);
  const keepFrom = indexAt(Math.max(0, y - 4 * CH));
  const keepTo = indexAt(Math.min(sc.scrollHeight - 1, y + 5 * CH));
  for (const i of Array.from(rendered)) if (i < keepFrom || i > keepTo) release(i);
  // The oldest turn comes with the history and takes longer.
  if (queue.size && !timer) timer = setTimeout(batch, queue.has(0) ? OLDEST_MS : 60);
}
function batch() {
  timer = null;
  const before = sc.scrollHeight;
  let count = 0;
  for (const i of queue) { if (!rendered.has(i)) { paint(turns[i], i, true); count++; } }
  queue.clear();
  log({ kind: 'render', count, heightBefore: before, heightAfter: sc.scrollHeight });
  schedule();
}
// Follow-the-end state of the thread. A script scroll updates the remembered position but keeps
// the state; only a gesture away from the end releases it.
let following = true;
let lastHandledTop = null;
const unfollow = (by) => { if (following) { following = false; log({ kind: 'unpin', by }); } };
sc.addEventListener('wheel', (e) => { if (e.deltaY < 0) unfollow('wheel'); }, { passive: true });
sc.addEventListener('keydown', (e) => { if (['PageUp', 'ArrowUp', 'Home'].includes(e.key)) unfollow('key'); });
sc.addEventListener('scroll', () => {
  lastHandledTop = sc.scrollTop;
  if (sc.scrollTop <= 0.5) log({ kind: 'top_seen' });
  schedule();
});
new ResizeObserver(() => {
  const m = sc.scrollTop;
  const end = sc.scrollHeight - sc.clientHeight;
  if (following && end - m > 24 && lastHandledTop !== null && Math.abs(lastHandledTop - m) <= 1) {
    log({ kind: 'pin_write', from: Math.round(m * 10) / 10, to: end, height: sc.scrollHeight });
    sc.scrollTo({ top: end, behavior: 'instant' });
  }
}).observe(transcript);
sc.scrollTop = sc.scrollHeight;
lastHandledTop = sc.scrollTop;
const first = indexAt(Math.max(0, sc.scrollTop - 0.5 * CH));
for (let i = first; i < N; i++) paint(turns[i], i, false);
log({ kind: 'open', top: sc.scrollTop, height: sc.scrollHeight });
</script>"""


def page_for(path: str) -> str:
    if "/c/follow-bottom" in path:
        return FOLLOW_HTML.replace("__RECORD__", json.dumps(RECORDS["v5-real"]))
    return HTML


def expected_rows(total: int) -> list[int]:
    return [(n * n * 17 + n * 43) % 251 for n in range(total)]


def first_pin_from_top(log):
    """The first write of the end position after the view reached the top, and its delay."""
    seen = None
    for entry in log:
        if entry["kind"] == "top_seen" and seen is None:
            seen = entry["t"]
        if entry["kind"] == "pin_write" and entry["from"] < 5 and seen is not None:
            return {**entry, "afterTopMs": entry["t"] - seen}
    return None


def check_record_replay(summary):
    """The page answered the jump as in the real v5 record."""
    record = RECORDS["v5-real"]
    pin = summary["firstPinFromTop"]
    assert summary["startScrollTop"] == record["startScrollTop"], summary
    assert pin is not None, summary
    assert abs(pin["to"] - record["reboundTop"]) <= 1, pin
    assert 0.6 * record["reboundAfterMs"] <= pin["afterTopMs"] <= 1.4 * record["reboundAfterMs"], pin


def run_case(ctx, target, gui, origin, tabid, name, expect_mode):
    target.goto("https://chatgpt.com/c/" + name)
    if name == "follow-bottom-released":
        # A wheel gesture upwards over the thread, as a user scroll before the capture.
        target.mouse.move(450, 320)
        target.mouse.wheel(0, -240)
        target.wait_for_timeout(400)
    total = target.evaluate("window.__total")
    start = target.evaluate("document.querySelector('main').scrollTop")
    digest = sha256(target.url.encode()).hexdigest()
    gui.goto(f"{origin}/scroll-capture.html#{tabid}:{digest}")
    gui.reload()
    gui.locator("#start").click()
    expect(gui.locator("#json")).to_be_enabled(timeout=300000)
    report = json.loads(gui.locator("#result").inner_text())
    if SAVE_DIR:
        (Path(SAVE_DIR) / f"{name}-{expect_mode}.json").write_text(json.dumps(report))
    if "coverage" not in report:
        raise AssertionError(("no coverage", report))
    top = report.get("top") or {}
    attempts = top.get("attempts") or []
    log = target.evaluate("window.__log")
    results = [a.get("result") for a in attempts]
    first_restore = next((e for e in log if e["kind"] == "restore" and e["from"] < 5), None)
    page_scroll = report.get("pageScroll") or {}
    summary = {
        "case": name,
        "expect": expect_mode,
        "status": report.get("status"),
        "stopReason": report.get("stopReason"),
        "reasons": report.get("reasons"),
        "startScrollTop": round(start, 1),
        "documentPx": total,
        "frames": report["coverage"]["frames"],
        "topWaitedMs": top.get("waitedMs"),
        "attempts": len(attempts),
        "rebounded": results.count("rebounded"),
        "directJumps": sum(1 for a in attempts if a.get("requestedTop") == 0 and a["before"]["scrollTop"] > 2000),
        "reachedTopOnce": top.get("reachedTopOnce"),
        "strategy": top.get("strategy"),
        "pageScroll": {k: v for k, v in page_scroll.items() if k != "samples"},
        "pageScrollFirstSample": (page_scroll.get("samples") or [None])[0],
        "pageLongMoves": sum(1 for e in log if e["kind"] == "long_move"),
        "pageRestores": sum(1 for e in log if e["kind"] == "restore"),
        "pagePinWrites": sum(1 for e in log if e["kind"] == "pin_write"),
        "pageUnpinned": [e["by"] for e in log if e["kind"] == "unpin"],
        "firstRestoreFromTop": first_restore,
        "firstPinFromTop": first_pin_from_top(log),
        "restore": (report.get("restore") or {}).get("restored"),
        "seams": {k: v for k, v in report.get("seams", {}).items() if k != "list"},
    }
    print(json.dumps(summary, ensure_ascii=False), flush=True)
    assert "PRIVATE_" not in json.dumps(report)
    assert "chatgpt.com/c/" not in json.dumps(report)
    follow = name.startswith("follow-bottom")
    if name == "follow-bottom-released":
        assert summary["pageUnpinned"] == ["wheel"], summary
    if expect_mode == "v5":
        assert name in ("jump-anchor", "follow-bottom"), "the v5 check covers these cases"
        assert report["status"] == "failed", summary
        allowed = {"top_scroll_rebounded"}
        if name == "follow-bottom":
            # v5 can stop during a transient visit to zero after the repeated page writes.
            allowed.add("top_visible_content_unstable")
        assert report["stopReason"] in allowed, summary
        assert report["coverage"]["frames"] == 0, summary
        assert summary["directJumps"] >= 2, summary
        if name == "follow-bottom":
            check_record_replay(summary)
            assert summary["rebounded"] >= 5, summary
        print(name, "PASS (v5 failure reproduced)", flush=True)
        return
    if expect_mode == "v7" and name == "follow-bottom":
        # Real v7 phenomena: rebound after the jump, rebounds while climbing, top reached for a
        # moment and then sent back to the end.
        check_record_replay(summary)
        assert report["status"] == "failed", summary
        assert report["stopReason"] == "top_scroll_rebounded", summary
        assert report["coverage"]["frames"] == 0, summary
        strategy = top["strategy"]
        assert strategy["jumpRebounds"] >= 1 and strategy["climbRebounds"] >= 1, summary
        assert top["reachedTopOnce"] and not top["reachedTop"], summary
        assert summary["directJumps"] == 1, summary
        assert summary["pagePinWrites"] >= 2, summary
        print(name, "PASS (v7 failure reproduced)", flush=True)
        return
    assert report["status"] == "complete", summary
    assert top["reachedTop"] and top["settled"], summary
    assert report["restore"]["restored"], summary
    strategy = top["strategy"]
    if expect_mode == "fixed":
        assert page_scroll.get("installed") is True, summary
    if name == "jump-anchor":
        assert first_restore is not None, summary
        if expect_mode == "fixed":
            # The page wrote its old reading position back: the writes are held, one more jump.
            assert strategy["jumpRebounds"] == 1, summary
            assert page_scroll["engagedAtAttempt"] is not None, summary
            assert strategy["pageGuardAt"] == page_scroll["engagedAtAttempt"], summary
            assert summary["directJumps"] == 2, summary
            assert page_scroll["blocked"] >= 1, summary
        else:
            assert strategy["jumpRebounds"] == 1, summary
            assert strategy["switchedToClimbAt"] in (0, 1), summary
            assert summary["directJumps"] == 1, summary
            assert all(a["mode"] == "climb" for a in attempts[1:]), summary
    elif name == "follow-bottom":
        assert expect_mode == "fixed", "the previous agents fail on follow-bottom"
        check_record_replay(summary)
        assert page_scroll["engagedAtAttempt"] is not None, summary
        assert strategy["pageGuardAt"] == page_scroll["engagedAtAttempt"], summary
        sample = summary["pageScrollFirstSample"]
        assert sample["api"] == "scrollTo" and sample["toMaxTop"] and not sample["blocked"], sample
        assert not sample["preservesView"], sample
        assert page_scroll["blocked"] >= 1, summary
        assert summary["directJumps"] == 2, summary
    elif name == "follow-bottom-released":
        # The page left the end before the capture: no page write, nothing held.
        assert summary["pagePinWrites"] == 0, summary
        assert strategy["jumpRebounds"] == 0, summary
        if expect_mode == "fixed":
            assert page_scroll["total"] == 0 and page_scroll["engagedAtAttempt"] is None, summary
    else:
        assert strategy["jumpRebounds"] == 0 and strategy["switchedToClimbAt"] is None, summary
        assert report["changes"]["heightChangedDuringWalk"] or report["heightChanges"]["duringTopSeekPx"], summary
        if expect_mode == "fixed":
            assert page_scroll["total"] == 0 and page_scroll["engagedAtAttempt"] is None, summary
    images = []
    gui.on("download", lambda item: images.append(item))
    check_merge_limit = expect_mode == "fixed" and name == "cv-long"
    if check_merge_limit:
        gui.locator('input[name="file-format"][value="png"]').check()
        gui.locator("#png-format").select_option("both")
    gui.locator("#save").click()
    expect(gui.locator("#save")).to_be_enabled(timeout=60000)
    if check_merge_limit:
        # Taller than the 16,384 px canvas edge: the merged PNG is streamed from the tiles.
        exported = json.loads(gui.locator("#result").inner_text())["export"]
        assert exported["status"] == "saved", exported
        assert exported["merged"] == {"status": "saved", "reason": None}, exported
        size = (report["tiles"][0]["width"], sum(t["height"] for t in report["tiles"]))
        assert size[1] > 16_384, size
        merged, split = split_merged(images, *size)
        assert len(split) == len(report["tiles"]), [png_size(item.path()) for item in images]
        assert_merged_equals_split(merged.path(), [item.path() for item in split])
        gui.locator("#png-format").select_option("split")
        print("merged PNG beyond 16,384 px: saved with all split PNGs", flush=True)
        pdf_images = []
        gui.on("download", lambda item: pdf_images.append(item))
        gui.locator('input[name="file-format"][value="pdf"]').check()
        gui.locator("#save").click()
        expect(gui.locator("#save")).to_be_enabled(timeout=120000)
        assert len(pdf_images) == 1 and pdf_images[0].suggested_filename.endswith(".pdf"), pdf_images
        from pypdf import PdfReader

        reader = PdfReader(pdf_images[0].path())
        exported = json.loads(gui.locator("#result").inner_text())["export"]
        assert exported["fileFormat"] == "pdf" and exported["status"] == "saved", exported
        assert exported["pdf"]["pages"] == len(reader.pages), exported
        assert len(reader.pages) >= 2, exported
        print(f"pdf multipage: {len(reader.pages)} pages from OPFS tiles", flush=True)
        gui.locator('input[name="file-format"][value="png"]').check()
        gui.locator("#png-format").select_option("split")
        images.clear()
        gui.locator("#save").click()
        expect(gui.locator("#save")).to_be_enabled(timeout=60000)
    gui.wait_for_timeout(500)
    actual = []
    for item in images:
        image = Image.open(item.path()).convert("RGB")
        actual.extend(image.getpixel((image.width // 2, y))[0] for y in range(image.height))
    expected = expected_rows(total)
    assert len(actual) == len(expected), (len(actual), len(expected))
    mismatch = next((i for i, (a, b) in enumerate(zip(actual, expected)) if a != b), None)
    assert mismatch is None, ("first mismatching row", mismatch)
    print(name, "PASS", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--build", default=".output/chrome-mv3-diagnostics")
    parser.add_argument("--expect", choices=("fixed", "v7", "v5"), default="fixed")
    parser.add_argument("--baseline", action="store_true", help="same as --expect v5")
    parser.add_argument("--save-report", default=None, help="directory for the JSON reports")
    parser.add_argument(
        "cases",
        nargs="*",
        default=["jump-anchor", "cv-long", "follow-bottom", "follow-bottom-released"],
    )
    args = parser.parse_args()
    global SAVE_DIR
    SAVE_DIR = args.save_report
    build = Path(args.build)
    if not build.is_absolute():
        build = ROOT / build
    with sync_playwright() as p, tempfile.TemporaryDirectory() as tmp:
        ext = Path(tmp) / "ext"
        shutil.copytree(build, ext)
        manifest = ext / "manifest.json"
        data = json.loads(manifest.read_text())
        data["host_permissions"].append("<all_urls>")
        manifest.write_text(json.dumps(data))
        ctx = p.chromium.launch_persistent_context(
            str(Path(tmp) / "profile"),
            channel="chromium",
            headless=True,
            viewport={"width": 900, "height": 641},
            accept_downloads=True,
            args=[
                "--no-sandbox",
                f"--disable-extensions-except={ext}",
                f"--load-extension={ext}",
            ],
        )
        worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
        origin = worker.url.rsplit("/", 1)[0]
        ctx.route(
            "https://chatgpt.com/**",
            lambda route: route.fulfill(
                status=200, content_type="text/html", body=page_for(route.request.url)
            ),
        )
        target = ctx.pages[0]
        target.goto("https://chatgpt.com/c/jump-anchor")
        tabid = worker.evaluate(
            "async()=> (await chrome.tabs.query({active:true,currentWindow:true}))[0].id"
        )
        gui = ctx.new_page()
        for name in args.cases:
            run_case(ctx, target, gui, origin, tabid, name, "v5" if args.baseline else args.expect)
        ctx.close()


if __name__ == "__main__":
    main()
