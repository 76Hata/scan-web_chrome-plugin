"""Chromium end-to-end regression for incremental PNG persistence and ownership."""

import json
import shutil
import tempfile
import time
from hashlib import sha256
from pathlib import Path

from playwright.sync_api import BrowserContext, Page, expect, sync_playwright
from scroll_capture_memory import HTML

BUILD = Path(__file__).resolve().parents[2] / ".output/chrome-mv3-diagnostics"
STORE = "scanweb-scroll-capture-v7"
ABANDONED = "02d8627a-c508-41a9-9a07-29fba2781ca7"
STORE_TREE = """
async (name) => {
  const base = await (await navigator.storage.getDirectory()).getDirectoryHandle(
    name, {create: true},
  );
  const sessions = {};
  for await (const entry of base.values()) {
    if (entry.kind === 'directory') {
      sessions[entry.name] = [];
      for await (const file of entry.values()) sessions[entry.name].push(file.name);
      sessions[entry.name].sort();
    }
  }
  return sessions;
}
"""


def open_result(ctx: BrowserContext, origin: str, tabid: int, url: str) -> Page:
    result = ctx.new_page()
    result.goto(
        f"{origin}/scroll-capture.html#{tabid}:{sha256(url.encode()).hexdigest()}"
    )
    expect(result.locator("#start")).to_be_enabled()
    return result


def report_of(page: Page) -> dict:
    expect(page.locator("#json")).to_be_enabled(timeout=60000)
    return json.loads(page.locator("#result").inner_text())


def wait_for_first_tile(page: Page) -> None:
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        available = page.evaluate(
            """async (name) => {
              const root = await navigator.storage.getDirectory();
              let base;
              try {
                base = await root.getDirectoryHandle(name);
              } catch (error) {
                if (error.name === 'NotFoundError') return false;
                throw error;
              }
              for await (const dir of base.values()) {
                if (dir.kind !== 'directory') continue;
                for await (const file of dir.values()) {
                  if (file.name === '0.png' && (await file.getFile()).size > 0) return true;
                }
              }
              return false;
            }""",
            STORE,
        )
        if available:
            return
        page.wait_for_timeout(100)
    raise AssertionError("first PNG did not appear in OPFS")


def run() -> None:
    with sync_playwright() as playwright, tempfile.TemporaryDirectory() as temp:
        extension = Path(temp) / "ext"
        shutil.copytree(BUILD, extension)
        manifest = extension / "manifest.json"
        data = json.loads(manifest.read_text())
        data["host_permissions"].append("<all_urls>")
        manifest.write_text(json.dumps(data))
        ctx = playwright.chromium.launch_persistent_context(
            str(Path(temp) / "profile"),
            channel="chromium",
            headless=True,
            viewport={"width": 900, "height": 641},
            accept_downloads=True,
            args=[
                "--no-sandbox",
                f"--disable-extensions-except={extension}",
                f"--load-extension={extension}",
            ],
        )
        try:
            worker = (
                ctx.service_workers[0]
                if ctx.service_workers
                else ctx.wait_for_event("serviceworker")
            )
            origin = worker.url.rsplit("/", 1)[0]
            url = "https://chatgpt.com/c/storage-lifecycle"
            ctx.route(
                "https://chatgpt.com/**",
                lambda route: route.fulfill(
                    status=200,
                    content_type="text/html",
                    # Span two 8,192-row tiles and leave time to interrupt after the first.
                    body=HTML.replace("__N__", "40"),
                ),
            )
            target = ctx.pages[0]
            target.goto(url)
            tabid = worker.evaluate(
                "async () => (await chrome.tabs.query({active:true,currentWindow:true}))[0].id"
            )
            result = open_result(ctx, origin, tabid, url)
            result.evaluate(
                """async ([name, id]) => {
                  const root = await navigator.storage.getDirectory();
                  const base = await root.getDirectoryHandle(name, {create: true});
                  const dir = await base.getDirectoryHandle(id, {create: true});
                  await dir.getFileHandle('0.png', {create: true});
                }""",
                [STORE, ABANDONED],
            )
            result.locator("#start").click()
            wait_for_first_tile(result)
            assert result.locator("#json").is_disabled(), (
                "first tile must persist during capture"
            )
            report = report_of(result)
            assert report["status"] == "complete", report
            tree = result.evaluate(STORE_TREE, STORE)
            assert len(tree) == 1 and ABANDONED not in tree, tree
            (active,) = tree.keys()
            assert tree[active] == ["0.png", "1.png"], tree
            print(
                "committed first tile before completion; unlocked orphan removed",
                flush=True,
            )

            other = open_result(ctx, origin, tabid, url)
            other.evaluate(
                """() => {
                  const create = FileSystemFileHandle.prototype.createWritable;
                  FileSystemFileHandle.prototype.createWritable = function (...args) {
                    if (this.name === '1.png') {
                      return Promise.reject(new DOMException('test quota', 'QuotaExceededError'));
                    }
                    return create.apply(this, args);
                  };
                }"""
            )
            other.locator("#start").click()
            failed = report_of(other)
            assert failed["status"] != "complete", failed
            assert failed["restore"]["restored"], failed
            tree = other.evaluate(STORE_TREE, STORE)
            assert len(tree) == 2 and tree[active] == ["0.png", "1.png"], tree
            (partial,) = set(tree) - {active}
            assert tree[partial] == ["0.png"], tree
            other.locator("#discard").click()
            expect(other.locator("#save")).to_be_disabled()
            # Save is disabled as soon as disposal starts. Wait for OPFS deletion.
            assert report_of(other)["export"]["status"] == "discarded"
            assert other.evaluate(STORE_TREE, STORE) == {active: ["0.png", "1.png"]}
            other.close()
            print(
                "write failure kept committed prefix, cleaned partial file and restored scroll",
                flush=True,
            )

            result.evaluate(
                """async ([name, id]) => {
                  const base = await (await navigator.storage.getDirectory())
                    .getDirectoryHandle(name);
                  const dir = await base.getDirectoryHandle(id);
                  await dir.removeEntry('1.png');
                }""",
                [STORE, active],
            )
            result.bring_to_front()
            result.locator("#save").click()
            expect(result.locator("#save")).to_be_enabled(timeout=20000)
            saved = report_of(result)
            assert saved["status"] == "complete", saved
            assert saved["export"]["status"] == "partial", saved
            assert saved["export"]["saved"] == 1, saved
            assert saved["export"]["reason"] == "tile_read_failed", saved
            result.locator("#discard").click()
            expect(result.locator("#save")).to_be_disabled()
            assert report_of(result)["export"]["status"] == "discarded"
            assert result.evaluate(STORE_TREE, STORE) == {}
            print(
                "save error distinguished from capture quality; discard removed remaining files",
                flush=True,
            )
            stopped = open_result(ctx, origin, tabid, url)
            stopped.locator("#start").click()
            wait_for_first_tile(stopped)
            stopped.locator("#stop").evaluate("(button) => button.click()")
            aborted = report_of(stopped)
            assert aborted["status"] == "incomplete", aborted
            assert "aborted_by_user" in aborted["reasons"], aborted
            assert aborted["restore"]["restored"], aborted
            kept = stopped.evaluate(STORE_TREE, STORE)
            assert len(kept) == 1 and "0.png" in next(iter(kept.values())), kept
            stopped.close()
            next_result = open_result(ctx, origin, tabid, url)
            next_result.locator("#start").click()
            assert report_of(next_result)["status"] == "complete"
            remaining = next_result.evaluate(STORE_TREE, STORE)
            assert len(remaining) == 1 and set(kept).isdisjoint(remaining), remaining
            print(
                "aborted after first tile; restored scroll and reclaimed files after close",
                flush=True,
            )
        finally:
            ctx.close()


if __name__ == "__main__":
    run()
