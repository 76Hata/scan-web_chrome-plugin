"""Binding of the region-scroll capture to the selection the user confirmed.

The selection is the reference. URL changes, SPA navigation and conversation switches made
before it do not stop the capture, and the panel shown when the selection is confirmed is the
one captured. Changes made after it stop the capture, and the diagnostic JSON records the reason.

Scenarios:
  load           selection right after the page has loaded
  before         same tab, no reload: pushState, hash change, replaceState, two conversation
                 switches (the panel element is replaced), then a selection with no change
  text-fragment  page opened with a #:~:text= fragment
  at-confirm     the page changes the URL in the click that confirms the selection (5 times)
  after          URL change or panel removal right after the selection, URL change during the
                 capture, navigation / closed tab / no change followed by a preview reload

Usage: python3 tests/manual/region_target_binding_e2e.py [--build DIR] [scenario ...]
"""

import argparse
import json
import re
import shutil
import tempfile
from pathlib import Path

from playwright.sync_api import BrowserContext, Page, expect, sync_playwright

from region_scroll_capture_e2e import HTML, ROOT, URL, save_diagnostic

OVERLAY = "#scanweb-region-overlay-root"
SHIELD = "html > div[aria-hidden=true]"
POINT = (386, 105)
# Page helpers of this test, added to the fixture of region_scroll_capture_e2e.py.
EXTRA = """<script>
window.switchConversation = (path, rows, offset) => {
  history.pushState(null, '', path + location.search);
  const next = document.createElement('div');
  next.id = 'outer';
  next.className = 'panel';
  pattern(next, rows, offset);
  next.firstElementChild.style.height = rows + 'px';
  document.querySelector('#outer').replaceWith(next);
  next.scrollTop = 172;
};
const after = new URLSearchParams(location.search).get('after');
if (new URLSearchParams(location.search).get('change') === 'at-confirm') {
  // Runs before the content script's listener of the same click: the URL changes in the event
  // that confirms the selection.
  let count = 0;
  addEventListener('contextmenu', () => {
    count += 1;
    history.pushState(null, '', '/region/c/at-confirm-' + count + location.search);
  }, true);
}
if (after === 'push' || after === 'hash' || after === 'remove') {
  addEventListener('contextmenu', () => setTimeout(() => {
    if (after === 'push') history.pushState(null, '', '/region/c/new-id' + location.search);
    if (after === 'hash') history.replaceState(null, '', location.href.split('#')[0] + '#reply-2');
    if (after === 'remove') document.querySelector('#outer').remove();
  }, 50), true);
}
if (after === 'mid-push') {
  // The capture seeks the top first and then walks down; the URL changes during the walk.
  let top = false;
  let changed = false;
  document.querySelector('#outer').addEventListener('scroll', (event) => {
    const panel = event.currentTarget;
    if (panel.scrollTop === 0) top = true;
    if (top && !changed && panel.scrollTop >= 400) {
      changed = true;
      history.pushState(null, '', '/region/c/new-id' + location.search);
    }
  });
}
</script>"""
# Reasons that name what went wrong when the target is lost after the selection.
LOST = {"target_changed", "target_closed", "selected_region_unavailable"}
# Reasons that only say that something failed.
GENERIC = {"preview_unavailable", "capture_setup_failed"}


def pattern_red(row: int, offset: int) -> int:
    at = row + offset
    return (at * at * 17 + at * 43) % 251


def select(target: Page, origin: str) -> Page:
    """Confirms the inner scroll panel at POINT as the selection and returns the preview tab."""
    popup = target.context.new_page()
    popup.goto(origin + "/popup.html")
    button = popup.get_by_role("button", name=re.compile("部分選択|Select area"))
    expect(button).to_be_enabled()
    target.bring_to_front()
    button.evaluate("(el) => el.click()")
    expect(target.locator(OVERLAY)).to_be_visible()
    if not popup.is_closed():
        popup.close()
    target.mouse.move(*POINT)
    target.keyboard.down("Control")
    expect(target.locator(OVERLAY + " > div")).to_have_css(
        "border-top-color", "rgb(162, 28, 175)"
    )
    with target.context.expect_page(timeout=45_000) as opened:
        target.mouse.click(*POINT, button="right")
    target.keyboard.up("Control")
    preview = opened.value
    preview.wait_for_load_state()
    expect(preview).to_have_url(re.compile(r"/preview\.html#\d+:[0-9a-f]{64}:[0-9a-f]{32}$"))
    return preview


def outcome(preview: Page) -> str:
    error = preview.locator("main.preview.error")
    image = preview.locator(".preview-pane img")
    expect(error.or_(image)).to_be_visible(timeout=90_000)
    return "error: " + error.inner_text().split("\n")[0] if error.count() else "image"


def assert_captured(target: Page, preview: Page, rows: int, offset: int) -> dict:
    """The preview shows the panel selected: its size and its row colours."""
    result = outcome(preview)
    assert result == "image", result
    probe = [0, 1, 171, 172, rows // 2, rows - 2, rows - 1]
    seen = preview.evaluate(
        """async (rows) => {
            const img = document.querySelector('.preview-pane img');
            await img.decode();
            const canvas = new OffscreenCanvas(img.naturalWidth, img.naturalHeight);
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0);
            return {
                width: img.naturalWidth,
                height: img.naturalHeight,
                red: rows.map((row) => ctx.getImageData(10, row, 1, 1).data[0]),
            };
        }""",
        probe,
    )
    assert (seen["width"], seen["height"]) == (370, rows), seen
    expected = [pattern_red(row, offset) for row in probe]
    off = [
        (row, got, want)
        for row, got, want in zip(probe, seen["red"], expected)
        if abs(got - want) > 2
    ]
    assert not off, f"rows differ from the selected panel (row, got, expected): {off}"
    diagnostic = save_diagnostic(preview, "scroll")
    assert diagnostic["status"] == "complete", diagnostic.get("reasons")
    expect(target.locator(SHIELD)).to_have_count(0)
    return diagnostic


def assert_stopped(preview: Page, allowed: set[str], stage: str | None = None) -> dict:
    """The capture did not complete and the diagnostic JSON names the reason."""
    shown = outcome(preview)
    diagnostic = save_diagnostic(preview, "scroll")
    reasons = set(diagnostic.get("reasons") or [])
    assert diagnostic["status"] != "complete", diagnostic
    assert reasons & allowed, f"expected one of {sorted(allowed)}: {diagnostic}"
    assert not reasons & GENERIC, f"generic reason recorded: {diagnostic}"
    if stage is not None:
        assert diagnostic.get("stage") == stage, diagnostic
    return {"shown": shown, "reasons": sorted(reasons), "stage": diagnostic.get("stage")}


def report(name: str, ok: bool, detail: object) -> bool:
    print(json.dumps({"case": name, "result": "PASS" if ok else "FAIL", "detail": detail},
                     ensure_ascii=False), flush=True)
    return ok


def check(name: str, run) -> bool:
    try:
        return report(name, True, run())
    except Exception as error:  # every case is reported; the scenario fails at the end
        return report(name, False, repr(error)[:600])


def scenario_load(ctx: BrowserContext, origin: str) -> list[bool]:
    target = ctx.pages[0]
    target.goto(URL + "?case=single")

    def run():
        preview = select(target, origin)
        try:
            return {"url": target.url, "status": assert_captured(target, preview, 1000, 0)["status"]}
        finally:
            preview.close()

    return [check("load", run)]


def scenario_before(ctx: BrowserContext, origin: str) -> list[bool]:
    target = ctx.pages[0]
    target.goto(URL + "?case=single")
    target.evaluate("window.originalDocument = document")
    loaded = target.url
    steps = [
        ("spa-push", "history.pushState(null, '', '/region/c/abc' + location.search)", 1000, 0),
        ("hash-change", "location.hash = '#reply-2'", 1000, 0),
        (
            "replace-query",
            "history.replaceState(null, '', location.href.split('#')[0] + '&model=x')",
            1000,
            0,
        ),
        ("conversation-switch", "switchConversation('/region/c/conv-2', 1500, 37)", 1500, 37),
        ("conversation-switch-back", "switchConversation('/region/c/conv-1', 1000, 0)", 1000, 0),
        ("repeat-no-change", "", 1000, 0),
    ]
    results = []
    for name, change, rows, offset in steps:

        def run(change=change, rows=rows, offset=offset):
            if change:
                target.evaluate(change)
            preview = select(target, origin)
            try:
                assert_captured(target, preview, rows, offset)
            finally:
                preview.close()
            assert target.evaluate("window.originalDocument === document"), "page reloaded"
            return {"url": target.url, "changedSinceLoad": target.url != loaded, "rows": rows}

        results.append(check(name, run))
    return results


def scenario_text_fragment(ctx: BrowserContext, origin: str) -> list[bool]:
    target = ctx.pages[0]
    target.goto("about:blank")
    target.goto(URL + "?case=single#:~:text=Regular")

    def run():
        preview = select(target, origin)
        try:
            assert_captured(target, preview, 1000, 0)
        finally:
            preview.close()
        return {"pageHref": target.evaluate("location.href")}

    return [check("text-fragment", run)]


def scenario_at_confirm(ctx: BrowserContext, origin: str) -> list[bool]:
    target = ctx.pages[0]
    target.goto("about:blank")
    target.goto(URL + "?case=single&change=at-confirm")
    results = []
    for attempt in range(1, 6):

        def run(attempt=attempt):
            preview = select(target, origin)
            try:
                assert_captured(target, preview, 1000, 0)
            finally:
                preview.close()
            assert f"/at-confirm-{attempt}?" in target.url, target.url
            return {"url": target.url}

        results.append(check(f"at-confirm-{attempt}", run))
    return results


def scenario_after(ctx: BrowserContext, origin: str) -> list[bool]:
    target = ctx.pages[0]
    worker = ctx.service_workers[0]
    results = []
    for kind in ("push", "hash", "remove"):
        target.goto("about:blank")
        target.goto(URL + f"?case=single&after={kind}")

        def run():
            preview = select(target, origin)
            try:
                return assert_stopped(preview, LOST)
            finally:
                preview.close()

        results.append(check(f"after-selection-{kind}", run))

    target.goto("about:blank")
    target.goto(URL + "?case=single&after=mid-push")

    def mid():
        preview = select(target, origin)
        try:
            return assert_stopped(preview, {"target_changed"})
        finally:
            preview.close()

    results.append(check("during-capture-push", mid))

    def reload_after(name: str, change, allowed: set[str], stage: str):
        page = ctx.new_page()
        page.goto(URL + "?case=single")

        def run():
            preview = select(page, origin)
            try:
                assert_captured(page, preview, 1000, 0)
                tab_id = int(re.search(r"#(\d+):", preview.url).group(1))
                change(page)
                preview.reload()
                detail = assert_stopped(preview, allowed, stage)
                detail["tabExists"] = worker.evaluate(
                    "async (id) => !!(await chrome.tabs.query({})).find((t) => t.id === id)",
                    tab_id,
                )
                return detail
            finally:
                preview.close()
                if not page.is_closed():
                    page.close()

        results.append(check(name, run))

    def navigate(page: Page) -> None:
        page.goto(URL + "?case=single&other=1")
        page.bring_to_front()

    # The first capture leaves the preview tab active; the target is brought back to the front so
    # that only the change under test can stop the reloaded preview.
    reload_after("navigated-then-reload", navigate, {"target_changed"}, "preview_open")
    reload_after("closed-then-reload", lambda page: page.close(), {"target_closed"}, "preview_open")
    reload_after(
        "reload-no-change",
        lambda page: page.bring_to_front(),
        {"selected_region_unavailable"},
        "prepare",
    )
    return results


SCENARIOS = {
    "load": scenario_load,
    "before": scenario_before,
    "text-fragment": scenario_text_fragment,
    "at-confirm": scenario_at_confirm,
    "after": scenario_after,
}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--build", default=".output/chrome-mv3-diagnostics")
    parser.add_argument("scenarios", nargs="*", choices=list(SCENARIOS))
    args = parser.parse_args()
    args.scenarios = args.scenarios or list(SCENARIOS)
    passed: list[bool] = []
    with sync_playwright() as playwright, tempfile.TemporaryDirectory() as tmp:
        ext = Path(tmp) / "ext"
        shutil.copytree(ROOT / args.build, ext)
        manifest = ext / "manifest.json"
        data = json.loads(manifest.read_text())
        # The popup is opened as a page, so activeTab is not granted and captureVisibleTab
        # needs <all_urls> (as in region_scroll_capture_e2e.py).
        data["host_permissions"].append("<all_urls>")
        manifest.write_text(json.dumps(data))
        ctx = playwright.chromium.launch_persistent_context(
            str(Path(tmp) / "profile"),
            channel="chromium",
            headless=True,
            viewport={"width": 900, "height": 640},
            accept_downloads=True,
            args=[
                "--no-sandbox",
                f"--disable-extensions-except={ext}",
                f"--load-extension={ext}",
            ],
        )
        try:
            if not ctx.service_workers:
                ctx.wait_for_event("serviceworker")
            origin = ctx.service_workers[0].url.rsplit("/", 1)[0]
            ctx.route(
                URL + "**",
                lambda route: route.fulfill(content_type="text/html", body=HTML + EXTRA),
            )
            for name in args.scenarios:
                passed += SCENARIOS[name](ctx, origin)
        finally:
            ctx.close()
    print(f"{sum(passed)}/{len(passed)} PASS", flush=True)
    if not all(passed):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
