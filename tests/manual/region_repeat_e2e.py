"""Exercise repeated selection on one document, including an interrupted capture."""

import argparse
import json
import re
import shutil
import tempfile
from pathlib import Path

from PIL import Image
from playwright.sync_api import Page, expect, sync_playwright

from region_scroll_capture_e2e import HTML, ROOT, URL
from scroll_capture_storage_e2e import STORE, STORE_TREE

OVERLAY = "#scanweb-region-overlay-root"
SHIELD = "html > div[aria-hidden=true]"
SCROLL_PREVIEW = re.compile(r"/(?:scroll-capture|preview)\.html#")


def select(target: Page, origin: str) -> None:
    popup = target.context.new_page()
    popup.goto(origin + "/popup.html")
    button = popup.get_by_role("button", name=re.compile("部分選択|Select area"))
    expect(button).to_be_enabled()
    target.bring_to_front()
    with popup.expect_event("close"):
        button.evaluate("el => el.click()")
    expect(target.locator(OVERLAY)).to_be_visible()


def capture(target: Page, origin: str, interrupt: bool = False) -> Page:
    select(target, origin)
    target.mouse.move(386, 105)
    target.keyboard.down("Control")
    expect(target.locator(OVERLAY + " > div")).to_have_css(
        "border-top-color", "rgb(162, 28, 175)"
    )
    with target.context.expect_page() as opened:
        target.mouse.click(386, 105, button="right")
    target.keyboard.up("Control")
    preview = opened.value
    expect(preview).to_have_url(SCROLL_PREVIEW)
    expect(target.locator(OVERLAY)).to_have_count(0)
    if interrupt:
        target.wait_for_function("document.querySelector('#outer').scrollTop === 0")
        expect(target.locator(SHIELD)).to_have_count(1)
        return preview
    expect(preview.locator("img").first).to_be_visible(timeout=30000)
    expect(target.locator(SHIELD)).to_have_count(0)
    assert target.evaluate("document.querySelector('#outer').scrollTop") == 172
    assert target.evaluate("window.originalDocument === document")
    return preview


def drag_capture(target: Page, origin: str) -> Page:
    select(target, origin)
    target.mouse.move(20, 20)
    target.mouse.down()
    target.mouse.move(180, 60, steps=4)
    with target.context.expect_page() as opened:
        target.mouse.up()
    preview = opened.value
    expect(preview).to_have_url(re.compile(r"/preview\.html\?id="))
    expect(preview.locator(".preview-pane img")).to_be_visible()
    expect(target.locator(OVERLAY)).to_have_count(0)
    assert target.evaluate("window.originalDocument === document")
    return preview


def save(preview: Page, cancel: bool) -> None:
    legacy = "/scroll-capture.html#" in preview.url
    if legacy:
        preview.locator('input[name="file-format"][value="png"]').check()
        preview.locator("#png-format").select_option("split")
        button = preview.locator("#save")
        if cancel:
            preview.evaluate("""async () => {
                const key = 'scanweb.savePrefs';
                const prefs = (await chrome.storage.local.get(key))[key];
                await chrome.storage.local.set({[key]: {...prefs, destinationMode: 'ask'}});
            }""")
    else:
        preview.locator('input[name="format"]').nth(1).check()
        preview.locator('input[name="destination"]').nth(0 if cancel else 1).check()
        button = preview.get_by_role("button", name=re.compile("保存する|^Save$"))
    if cancel:
        preview.evaluate("""() => {
            window.showSaveFilePicker = async () => {
                document.body.dataset.cancelledPicker = "true";
                throw new DOMException('', 'AbortError');
            };
        }""")
        button.click()
        expect(preview.locator("body")).to_have_attribute(
            "data-cancelled-picker", "true"
        )
    else:
        with preview.expect_download() as download:
            button.click()
        with Image.open(download.value.path()) as image:
            assert image.size == ((160, 40) if "?id=" in preview.url else (370, 1000)), image.size
    expect(button).to_be_enabled()


def run(target: Page, origin: str, case: str) -> None:
    target.goto(URL + "?case=single")
    target.evaluate("window.originalDocument = document")
    if case == "interrupt":
        first = capture(target, origin, interrupt=True)
        first.close()
        expect(target.locator(SHIELD)).to_have_count(0, timeout=2500)
        target.wait_for_function(
            "document.querySelector('#outer').scrollTop === 172", timeout=4000
        )
        capture(target, origin).close()
        print("capture interrupted → same-tab retry PASS", flush=True)
        return
    if case == "restart":
        worker = target.context.service_workers[0]
        worker.evaluate("""() => {
            globalThis.cancelCount = 0;
            chrome.runtime.onMessage.addListener(message => {
                if (message.type === 'REGION_CANCELLED') globalThis.cancelCount++;
            });
        }""")
        select(target, origin)
        first_overlay = target.locator(OVERLAY).element_handle()
        select(target, origin)
        assert first_overlay and not first_overlay.evaluate("el => el.isConnected")
        target.keyboard.press("Escape")
        expect(target.locator(OVERLAY)).to_have_count(0)
        capture(target, origin).close()
        count = worker.evaluate("globalThis.cancelCount")
        assert count == 1, f"Escape sent {count} cancellation events"
        print("selection restart → Escape → retry PASS", flush=True)
        return
    take = drag_capture if case == "drag" else capture
    first = take(target, origin)
    save(first, cancel=False)
    second = take(target, origin)
    print(case, "save → same-tab retry PASS", flush=True)
    save(second, cancel=True)
    third = take(target, origin)
    print(case, "save cancellation → same-tab retry PASS", flush=True)
    if case == "repeat":
        before = third.evaluate(STORE_TREE, STORE)
        assert len(before) == 3, before
    third.close()
    fourth = take(target, origin)
    if case == "repeat":
        after = fourth.evaluate(STORE_TREE, STORE)
        assert len(after) == 3 and len(set(before) & set(after)) == 2, (before, after)
        assert all(files == ["0.png"] for files in after.values()), after
        print("closed preview reclaimed, live previews preserved PASS", flush=True)
    print(case, "preview closed → same-tab retry PASS", flush=True)
    for preview in (first, second, fourth):
        preview.close()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--build", default=".output/chrome-mv3-diagnostics")
    parser.add_argument("cases", nargs="+", choices=["drag", "repeat", "interrupt", "restart"])
    args = parser.parse_args()
    with sync_playwright() as playwright, tempfile.TemporaryDirectory() as tmp:
        ext = Path(tmp) / "ext"
        shutil.copytree(ROOT / args.build, ext)
        manifest = ext / "manifest.json"
        data = json.loads(manifest.read_text())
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
        worker = (
            ctx.service_workers[0]
            if ctx.service_workers
            else ctx.wait_for_event("serviceworker")
        )
        origin = worker.url.rsplit("/", 1)[0]
        ctx.route(
            URL + "**", lambda route: route.fulfill(content_type="text/html", body=HTML)
        )
        for case in args.cases:
            run(ctx.pages[0], origin, case)
        ctx.close()


if __name__ == "__main__":
    main()
