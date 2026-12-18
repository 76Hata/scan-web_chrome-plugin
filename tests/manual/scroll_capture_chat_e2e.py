"""Scroll capture of a ChatGPT-like conversation at device pixel ratio 1.5 (Chromium, built
diagnostics extension). The page is generated in the browser from a fixed seed: turns with
content-visibility and a small size estimate (the scroll height grows while the walk renders
them), a wide band that is mostly background, user bubbles, code blocks, tables and icon rows.

Cases
- chat-bottom: starts at the end, as a conversation opens.
- chat-middle: starts in the middle; the turn under the band centre gains a hidden label while
  the page scrolls, so its text changes.

For each case the saved PNG tiles are joined and compared row by row with a rendering of the
whole conversation, and the restored view must show the same paragraph at the band centre.

usage: python tests/manual/scroll_capture_chat_e2e.py [--ext DIR] [case ...]
"""

import argparse
import json
import shutil
import tempfile
from hashlib import sha256
from pathlib import Path

import numpy as np
from PIL import Image
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[2]
PAGE = r"""<!doctype html><meta charset=utf-8><style>
body{margin:0;font-family:'Noto Sans CJK JP',sans-serif;font-size:16px;line-height:28px;color:#0d0d0d;background:#fff}
.side{position:fixed;left:0;top:0;bottom:0;width:260px;background:#f9f9f9}
.top{position:fixed;left:260px;right:0;top:0;height:52px;background:#fff;border-bottom:1px solid #eee;z-index:3}
main{position:fixed;left:260px;right:0;top:52px;bottom:0;overflow-y:auto}
body.ref main{position:absolute;bottom:auto;overflow:visible}
body.ref .top{display:none}
.thread{max-width:768px;margin:0 auto;padding:0 24px}
article{padding:24px 0;content-visibility:auto;contain-intrinsic-size:auto 160px}
.bubble-row{display:flex;justify-content:flex-end}
.bubble{background:#f4f4f4;border-radius:18px;padding:10px 20px;max-width:70%}
.code{background:#0d0d0d;color:#f8f8f2;border-radius:6px;margin:16px 0;font-size:14px;line-height:22px}
.code-head{display:flex;justify-content:space-between;background:#2f2f2f;color:#b4b4b4;padding:6px 16px;border-radius:6px 6px 0 0;font-size:12px;line-height:20px}
pre{margin:0;padding:16px;font-family:'Noto Sans Mono CJK JP',monospace;white-space:pre}
table{border-collapse:collapse;margin:16px 0}th,td{border:1px solid #ddd;padding:4px 12px}
hr{border:none;border-top:1px solid #ddd;margin:32px 0}
.actions{display:flex;gap:8px;margin-top:8px;height:16px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
#end{height:40px}
</style><div class="side"></div><div class="top"></div><main><div class="thread"></div><div id="end"></div></main>
<script>
const params = new URLSearchParams(location.hash.slice(1));
const kind = location.pathname.split('/').pop();
let seed = 7;
const rnd = () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
  t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const pick = (a) => a[Math.floor(rnd() * a.length)];
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const JA = 'スクロール 撮影 継ぎ目 画像 確認 結果 要素 位置 復元 会話 本文 表示 設定 処理 方法 原因 修正 テスト 対象 範囲'.split(' ');
const EN = 'PRIVATE the capture seam frame scroll element browser render layout content height offset value'.split(' ');
const sentence = (n) => { const w = []; for (let i = 0; i < n; i++) w.push(rnd() < 0.6 ? pick(JA) : pick(EN));
  const parts = []; for (let i = 0; i < w.length; i += 3) parts.push(w.slice(i, i + 3).join(' ')); return parts.join('、') + '。'; };
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const icon = '<svg viewBox="0 0 16 16" width="16" height="16"><rect x="3" y="3" width="10" height="10" rx="2" fill="none" stroke="#5d5d5d" stroke-width="1.5"/></svg>';
function assistant(i) {
  const a = el('article'); a.dataset.testid = 'conversation-turn-' + i; a.dataset.turnId = 'PRIVATE_' + i;
  const body = el('div');
  for (let b = int(3, 8); b > 0; b--) {
    const k = rnd();
    if (k < 0.4) { let t = ''; for (let n = int(1, 4); n > 0; n--) t += sentence(int(6, 12)); body.append(el('p', '', t)); }
    else if (k < 0.55) body.append(el('h3', '', sentence(3)));
    else if (k < 0.7) { const ul = el('ul'); for (let n = int(2, 5); n > 0; n--) ul.append(el('li', '', sentence(int(2, 8)))); body.append(ul); }
    else if (k < 0.82) { const c = el('div', 'code'); const h = el('div', 'code-head'); h.append(el('span', '', 'python'), el('span', '', 'Copy code'));
      const lines = []; for (let n = int(4, 18); n > 0; n--) lines.push(rnd() < 0.2 ? '' : '    '.repeat(int(0, 2)) + `value_${int(0, 99)} = compute(${int(0, 999)})`);
      const pre = el('pre'); pre.append(el('code', '', lines.join('\n'))); c.append(h, pre); body.append(c); }
    else if (k < 0.9) { const t = el('table'); const head = el('tr'); ['項目', '値', '備考'].forEach((x) => head.append(el('th', '', x))); t.append(head);
      for (let n = int(2, 6); n > 0; n--) { const r = el('tr'); r.append(el('td', '', pick(JA)), el('td', '', String(int(0, 9999))), el('td', '', pick(EN))); t.append(r); } body.append(t); }
    else body.append(el('hr'));
  }
  const actions = el('div', 'actions'); actions.innerHTML = icon.repeat(5);
  a.append(body, actions); return a;
}
function user(i) {
  const a = el('article'); a.dataset.testid = 'conversation-turn-' + i; a.dataset.turnId = 'PRIVATE_' + i;
  const row = el('div', 'bubble-row'); row.append(el('div', 'bubble', sentence(int(2, 20)))); a.append(row); return a;
}
const thread = document.querySelector('.thread');
for (let i = 0; i < 16; i++) thread.append(user(2 * i), assistant(2 * i + 1));
const sc = document.querySelector('main');
const end = document.querySelector('#end');
if (params.get('width')) { document.body.classList.add('ref'); sc.style.width = params.get('width') + 'px'; sc.style.right = 'auto'; end.style.height = params.get('end') + 'px'; }
// Keeps the end position on whole device pixels (an even number of CSS px at DPR 1.5).
else new ResizeObserver(() => { end.style.height = (40 + (sc.scrollHeight - end.offsetHeight - sc.clientHeight) % 2) + 'px'; }).observe(thread);
window.centreText = () => { const r = sc.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + sc.clientWidth / 2, r.top + sc.clientHeight / 2);
  const p = hit && hit.closest('p,li,h3,td,th,pre,.bubble'); return p ? p.textContent : null; };
// The end stays pinned while the turns render after opening, then the page leaves the position.
if (kind === 'chat-bottom') {
  const pin = new ResizeObserver(() => { sc.scrollTop = sc.scrollHeight; });
  pin.observe(thread);
  setTimeout(() => pin.disconnect(), 1200);
}
if (kind === 'chat-middle') {
  sc.scrollTop = 1600;
  // A label for the turn under the band centre, as hover controls add text to a turn.
  let labelled = null;
  sc.addEventListener('scroll', () => {
    const r = sc.getBoundingClientRect();
    const turn = document.elementFromPoint(r.left + sc.clientWidth / 2, r.top + 60)?.closest('article');
    if (!turn || turn === labelled) return;
    labelled?.querySelector('.sr')?.remove();
    turn.append(el('span', 'sr', 'PRIVATE label ' + performance.now()));
    labelled = turn;
  });
}
</script>"""


def joined(paths):
    images = [Image.open(path).convert("RGB") for path in paths]
    out = Image.new("RGB", (images[0].width, sum(i.height for i in images)))
    y = 0
    for image in images:
        out.paste(image, (0, y))
        y += image.height
    return out


def compare(output, reference, skip, block=32, search=8):
    """Checks the joined output against a rendering of the whole conversation. The band starts
    `skip` device rows below the top of the content (rows under a pinned bar are never shown).
    A missing or repeated row would move everything after it, so every textured block of
    `block` rows must match the reference best without a shift. Rows that differ only by
    anti-aliasing (the reference is rasterized in one piece) are counted separately."""
    out = np.asarray(output, dtype=np.int16)
    ref = np.asarray(reference, dtype=np.int16)[skip:]
    height = min(len(out), len(ref))
    misaligned = []
    for y in range(search, height - block - search, block):
        part = out[y:y + block]
        if part.max() - part.min() < 8:
            continue
        sad = {d: int(np.abs(ref[y + d:y + d + block] - part).sum()) for d in range(-search, search + 1)}
        best = min(sad, key=lambda d: (sad[d], abs(d)))
        if best != 0:
            misaligned.append((y, best))
    diff = np.abs(out[:height] - ref[:height]).max(axis=2)
    return {
        "outputRows": len(out),
        "expectedRows": len(ref),
        "skippedTopRows": skip,
        "misalignedBlocks": len(misaligned),
        "firstMisalignedBlocks": misaligned[:5],
        "rowsWithPixelDiff": int((diff.max(axis=1) > 0).sum()),
        "pixelsDifferingOver24": int((diff > 24).sum()),
        "comparedPixels": int(diff.size),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--ext", default=str(ROOT / ".output/chrome-mv3-diagnostics"))
    parser.add_argument("--expect-v3", action="store_true", help="the extension is the v3 build")
    parser.add_argument("cases", nargs="*", default=["chat-bottom", "chat-middle"])
    args = parser.parse_args()
    with sync_playwright() as p, tempfile.TemporaryDirectory() as tmp:
        ext = Path(tmp) / "ext"
        shutil.copytree(args.ext, ext)
        manifest = ext / "manifest.json"
        data = json.loads(manifest.read_text())
        data["host_permissions"].append("<all_urls>")
        manifest.write_text(json.dumps(data))
        ctx = p.chromium.launch_persistent_context(
            str(Path(tmp) / "profile"),
            channel="chromium",
            headless=True,
            # A window at scale factor 1.5 without emulation: the page and captureVisibleTab
            # both see devicePixelRatio 1.5, as on a display scaled to 150%.
            no_viewport=True,
            accept_downloads=True,
            args=[
                "--no-sandbox",
                "--force-device-scale-factor=1.5",
                "--window-size=1280,683",
                f"--disable-extensions-except={ext}",
                f"--load-extension={ext}",
            ],
        )
        # References are rendered by a second browser with the same window scale and size.
        refs = p.chromium.launch_persistent_context(
            str(Path(tmp) / "ref-profile"),
            channel="chromium",
            headless=True,
            no_viewport=True,
            args=["--no-sandbox", "--force-device-scale-factor=1.5", "--window-size=1280,683"],
        )
        worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
        origin = worker.url.rsplit("/", 1)[0]
        ctx.route("https://chatgpt.com/**", lambda route: route.fulfill(status=200, content_type="text/html", body=PAGE))
        target = ctx.pages[0]
        target.goto("https://chatgpt.com/c/chat-bottom")
        tabid = worker.evaluate("async()=> (await chrome.tabs.query({active:true,currentWindow:true}))[0].id")
        gui = ctx.new_page()
        failures = []
        for name in args.cases:
            target.goto("https://chatgpt.com/c/" + name)
            target.evaluate("document.fonts.ready")
            target.wait_for_timeout(1500)
            geometry = target.evaluate("({dpr: devicePixelRatio, w: innerWidth, h: innerHeight})")
            before = target.evaluate("({text: centreText(), top: document.querySelector('main').scrollTop, height: document.querySelector('main').scrollHeight})")
            digest = sha256(target.url.encode()).hexdigest()
            gui.goto(f"{origin}/scroll-capture.html#{tabid}:{digest}")
            gui.reload()
            gui.locator("#start").click()
            expect(gui.locator("#json")).to_be_enabled(timeout=120000)
            report = json.loads(gui.locator("#result").inner_text())
            after = target.evaluate("({text: centreText(), top: document.querySelector('main').scrollTop, height: document.querySelector('main').scrollHeight, width: document.querySelector('main').clientWidth, end: document.querySelector('#end').offsetHeight})")
            assert "PRIVATE" not in json.dumps(report), "page text in the report"
            summary = {
                "case": name,
                "status": report.get("status"),
                "reasons": report.get("reasons"),
                "frames": report["coverage"]["frames"],
                "scale": report.get("scale"),
                "window": geometry,
                "devicePixelRatio": report.get("devicePixelRatio"),
                "seams": {k: v for k, v in report["seams"].items() if k != "list"},
                "heightChanges": report.get("heightChanges"),
                "restore": report.get("restore"),
                "before": {"top": before["top"], "height": before["height"]},
                "after": {"top": after["top"], "height": after["height"]},
                "sameCentreText": before["text"] == after["text"],
            }
            images = []

            def on_download(item):
                images.append(item)

            if report.get("tiles"):
                gui.on("download", on_download)
                gui.locator("#save").click()
                expect(gui.locator("#save")).to_be_enabled(timeout=60000)
                gui.wait_for_timeout(500)
                gui.remove_listener("download", on_download)
                assert len(images) == len(report["tiles"]), (len(images), len(report["tiles"]))
                output = joined([item.path() for item in images])
                ref = refs.new_page()
                ref.route("https://chatgpt.com/**", lambda route: route.fulfill(status=200, content_type="text/html", body=PAGE))
                ref.goto(f"https://chatgpt.com/c/{name}#width={after['width']}&end={after['end']}")
                ref.evaluate("document.fonts.ready")
                # The view grows with the page until every turn is rendered at its real size; the
                # scale factor stays the window's 1.5.
                cdp = refs.new_cdp_session(ref)
                total = 0
                for _ in range(20):
                    ref.wait_for_timeout(300)
                    height = ref.evaluate("document.querySelector('main').scrollHeight")
                    if height == total:
                        break
                    total = height
                    cdp.send("Emulation.setDeviceMetricsOverride", {"width": 1280, "height": 52 + total, "deviceScaleFactor": 0, "mobile": False})
                assert ref.evaluate("devicePixelRatio") == 1.5
                shot = Path(tmp) / f"{name}-ref.png"
                ref.screenshot(path=str(shot), clip={"x": 260, "y": 52, "width": after["width"], "height": total}, scale="device")
                ref.close()
                reference = Image.open(shot).convert("RGB")
                skip = round(report["bandOffset"] * report["scale"])
                summary["image"] = {**compare(output, reference, skip), "referenceCssHeight": total}
                keep = Path(tempfile.gettempdir()) / f"scanweb-e2e-{name}"
                keep.mkdir(exist_ok=True)
                output.save(keep / "output.png")
                reference.save(keep / "reference.png")
                summary["image"]["saved"] = str(keep)
            print(json.dumps(summary, ensure_ascii=False), flush=True)
            if args.expect_v3:
                continue
            ok = (
                report["status"] == "complete"
                and report["restore"]["restored"]
                and summary["sameCentreText"]
                and summary.get("image", {}).get("misalignedBlocks") == 0
                # The last device row can stay below the end of a scroller at a fractional ratio.
                and 0 <= summary["image"]["expectedRows"] - summary["image"]["outputRows"] <= 1
            )
            if not ok:
                failures.append(name)
        ctx.close()
        refs.close()
    if failures:
        raise SystemExit(f"failed: {failures}")


if __name__ == "__main__":
    main()
