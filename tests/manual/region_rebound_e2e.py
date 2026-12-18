"""Replay page writes after the first frame in the real partial selection flow."""

import argparse
import json
import shutil
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from region_repeat_e2e import select
from region_scroll_capture_e2e import HTML, ROOT, URL, save_diagnostic

SCRIPT = """
<script>
window.writes = 0;
let walking = false;
outer.addEventListener('scroll', () => {
  if (outer.scrollTop === 0) walking = true;
  if (!walking || outer.scrollTop !== 200 || (window.writes && !REPEAT)) return;
  setTimeout(() => {
    if (outer.scrollTop === 200) {
      window.writes++;
      outer.scrollTop = DEST;
    }
  }, 120);
});
</script>
"""


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--build", default=".output/chrome-mv3-diagnostics")
    parser.add_argument("--baseline", action="store_true")
    args = parser.parse_args()
    with sync_playwright() as pw, tempfile.TemporaryDirectory() as tmp:
        ext = Path(tmp) / "ext"
        shutil.copytree(ROOT / args.build, ext)
        manifest = ext / "manifest.json"
        data = json.loads(manifest.read_text())
        data["host_permissions"].append("<all_urls>")
        manifest.write_text(json.dumps(data))
        ctx = pw.chromium.launch_persistent_context(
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
        target = ctx.pages[0]
        for name, url, dest, repeat in [
            ("pin", "https://chatgpt.com/c/synthetic", 750, True),
            ("back", URL, 0, False),
            ("persistent", URL, 0, True),
        ]:
            html = HTML + SCRIPT.replace("REPEAT", json.dumps(repeat)).replace(
                "DEST", str(dest)
            )
            target.route(
                url, lambda route: route.fulfill(content_type="text/html", body=html)
            )
            target.goto(url)
            select(target, origin)
            target.mouse.move(386, 105)
            target.keyboard.down("Control")
            with ctx.expect_page() as opened:
                target.mouse.click(386, 105, button="right")
            target.keyboard.up("Control")
            page = opened.value
            expect(page.locator("#result")).to_contain_text("coverage", timeout=40000)
            report = json.loads(page.locator("#result").text_content())
            print(
                name,
                target.evaluate("window.writes"),
                report["status"],
                report["reasons"],
                report["coverage"]["frames"],
                report["pageScroll"],
                flush=True,
            )
            assert target.evaluate("window.writes") >= 1
            assert report["restore"]["restored"]
            if args.baseline or name == "persistent":
                assert report["status"] == "incomplete"
            else:
                assert report["status"] == "complete"
                assert report["coverage"]["outputRows"] == 1000
                page.locator('input[name="format"][value="pdf"]').check()
                with page.expect_download() as saved:
                    page.locator("#save").click()
                assert saved.value.path().read_bytes().startswith(b"%PDF")
                expect(page.locator("#save")).to_be_enabled()
            if not args.baseline:
                diagnostic = save_diagnostic(page, "scroll")
                assert diagnostic["changes"]["displacedSteps"] == (
                    3 if name == "persistent" else 1
                )
                sample = diagnostic["changes"]["displacementSamples"][0]
                assert sample["actual"] == dest and sample["requested"] == 200
                assert sample["guarded"] == (name == "pin")
                if name == "persistent":
                    assert "scroll_position_unstable" in diagnostic["reasons"]
                else:
                    assert diagnostic["export"]["pdf"]["status"] == "saved"
            page.close()
            target.unroute(url)
        ctx.close()


if __name__ == "__main__":
    main()
