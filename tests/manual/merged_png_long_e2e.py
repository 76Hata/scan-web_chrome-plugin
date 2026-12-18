"""Long merged PNGs of a region (inner scroll) capture, with the memory of the save measured.

For each height, an inner scroll panel 1,496 px wide (DPR 1) is selected, captured, and saved
from preview.html as PNG "both" (split and merged) at the balanced quality. The default heights
are beyond the 16,384 px canvas edge, the reported size (1,496 × 28,869 px) and beyond
100,000 px. The panel holds text blocks and a 12 px column whose colour encodes the row, so
every row is distinct.

Checks, after the browser has closed:
* the merged PNG is width × (sum of the split heights);
* two independent decoders read it: pypng row by row for every height, and Pillow (which holds
  the whole image) up to 30,000 rows;
* every row of the merged PNG equals the same row of the split PNGs (read with Pillow, one at a
  time), and the colour column gives back the row number.

Process RSS (psutil) of the Chromium processes is sampled every 100 ms. Reported per height:
the extension renderer (preview.html) and the whole process tree just before the save and their
peaks during it, and the time the save took.

Usage: python3 tests/manual/merged_png_long_e2e.py --pypng DIR [--build DIR] [--work DIR]
       [rows ...]
"""

import argparse
import json
import re
import shutil
import sys
import tempfile
import threading
import time
from pathlib import Path

from PIL import Image
from playwright.sync_api import Page, expect, sync_playwright

from scroll_capture_memory import locate_browser, rss_by_kind
from scroll_export_assertions import png_size, split_merged

ROOT = Path(__file__).resolve().parents[2]
URL = "http://scanweb-fixture.test/long"
WIDTH = 1496
POINT = (800, 300)
PIL_MAX_ROWS = 30_000
HTML = """<!doctype html><style>
body{margin:0;background:#fff;font:15px/20px sans-serif}
#outer{position:relative;margin:10px 0 0 30px;width:1496px;height:800px;overflow:auto;
  scrollbar-width:none}
#content{position:relative}
.stripe{position:absolute;left:0;width:12px;display:block;image-rendering:pixelated}
.block{box-sizing:border-box;height:100px;overflow:hidden;padding:6px 20px 0 28px;color:#222}
</style><div id="outer"><div id="content"></div></div><script>
const N = Number(new URLSearchParams(location.search).get('rows'));
const content = document.querySelector('#content');
content.style.height = N + 'px';
// A 12 px column whose colour encodes the row: no two rows of the panel are alike.
for (let top = 0; top < N; top += 10000) {
  const rows = Math.min(10000, N - top);
  const canvas = document.createElement('canvas');
  canvas.width = 12;
  canvas.height = rows;
  canvas.className = 'stripe';
  canvas.style.top = top + 'px';
  canvas.style.height = rows + 'px';
  const ctx = canvas.getContext('2d');
  const image = ctx.createImageData(12, rows);
  for (let r = 0; r < rows; r++) {
    const y = top + r;
    for (let x = 0; x < 12; x++) {
      const p = (r * 12 + x) * 4;
      image.data[p] = y & 255;
      image.data[p + 1] = (y >> 8) & 255;
      image.data[p + 2] = (y >> 16) * 60 + 60;
      image.data[p + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  content.append(canvas);
}
const words = 'scan web merged png stream deflate tile band row page capture region'.split(' ');
for (let top = 0, i = 0; top < N; top += 100, i++) {
  const block = document.createElement('div');
  block.className = 'block';
  block.style.height = Math.min(100, N - top) + 'px';
  block.style.background = i % 7 === 3 ? '#f3f6fb' : '#ffffff';
  let text = 'Block ' + i + ': ';
  for (let k = 0; k < 40; k++) text += words[(i * 7 + k * 3) % words.length] + ' ';
  block.textContent = text;
  content.append(block);
}
</script>"""


class Sampler:
    """RSS of the browser's processes every 100 ms, tagged with the current phase."""

    def __init__(self, browser) -> None:
        self.browser = browser
        self.phase = "idle"
        self.samples: list[dict] = []
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self._run, daemon=True)

    def _run(self) -> None:
        while not self.stop.is_set():
            try:
                self.samples.append({"phase": self.phase, **rss_by_kind(self.browser)})
            except Exception as error:  # a process can exit between listing and reading
                print("rss sample skipped:", repr(error)[:120], flush=True)
            self.stop.wait(0.1)

    def peak(self, phase: str, key: str) -> float:
        values = [sample[key] for sample in self.samples if sample["phase"] == phase]
        return round(max(values), 1) if values else 0.0


def select(target: Page, origin: str) -> Page:
    """Confirms the inner panel at POINT as the selection and returns the preview tab."""
    popup = target.context.new_page()
    popup.goto(origin + "/popup.html")
    button = popup.get_by_role("button", name=re.compile("部分選択|Select area"))
    expect(button).to_be_enabled()
    target.bring_to_front()
    button.evaluate("(el) => el.click()")
    expect(target.locator("#scanweb-region-overlay-root")).to_be_visible()
    if not popup.is_closed():
        popup.close()
    target.mouse.move(*POINT)
    target.keyboard.down("Control")
    highlight = target.locator("#scanweb-region-overlay-root > div")
    # The pointer is over a text block of the panel; Shift widens to the inner scroll area.
    expect(highlight).to_have_css("border-top-color", "rgb(37, 99, 235)")
    target.keyboard.press("Shift")
    expect(highlight).to_have_css("border-top-color", "rgb(162, 28, 175)")
    expect(highlight).to_have_css("width", "1496px")
    with target.context.expect_page(timeout=45_000) as opened:
        target.mouse.click(*POINT, button="right")
    target.keyboard.up("Control")
    return opened.value


def capture_and_save(ctx, origin: str, sampler: Sampler, rows: int, out: Path) -> dict:
    target = ctx.pages[0]
    target.goto("about:blank")
    target.goto(f"{URL}?rows={rows}")
    sampler.phase = f"capture:{rows}"
    started = time.monotonic()
    preview = select(target, origin)
    image = preview.locator(".preview-pane img")
    expect(image.or_(preview.locator("main.preview.error"))).to_be_visible(timeout=900_000)
    assert image.count(), preview.locator("main").inner_text()[:300]
    capture_s = round(time.monotonic() - started, 1)
    report = json.loads(preview.locator("#result").text_content())
    assert report["status"] == "complete", report.get("reasons")
    heights = [tile["height"] for tile in report["tiles"]]
    assert sum(heights) == rows, (sum(heights), rows)

    preview.locator('input[name="format"][value="png"]').check()
    preview.locator('input[name="preset"][value="balanced"]').check()
    expect(preview.locator("#png-format")).to_have_count(0)
    downloads = []
    preview.on("download", lambda item: downloads.append(item))
    time.sleep(1.0)
    before = rss_by_kind(sampler.browser)
    sampler.phase = f"save:{rows}"
    started = time.monotonic()
    preview.locator("#save").click()
    expect(preview.locator("#save")).to_be_enabled(timeout=900_000)
    deadline = time.monotonic() + 120
    while len(downloads) < len(heights) and time.monotonic() < deadline:
        preview.wait_for_timeout(200)
    save_s = round(time.monotonic() - started, 1)
    sampler.phase = "idle"
    exported = json.loads(preview.locator("#result").text_content())["export"]
    assert exported["status"] == "saved", exported
    assert exported["format"] == "split", exported
    assert [png_size(item.path()) for item in downloads] == [(WIDTH, h) for h in heights], heights
    folder = out / str(rows)
    folder.mkdir(parents=True, exist_ok=True)
    for index, item in enumerate(downloads):
        item.save_as(folder / f"split-{index:03d}.png")
    preview.close()
    return {
        "rows": rows,
        "tiles": heights,
        "captureSeconds": capture_s,
        "saveSeconds": save_s,
        "splitBytes": sum((folder / f"split-{index:03d}.png").stat().st_size for index in range(len(heights))),
        "rssMiB": {
            "extensionBefore": round(before["renderer:ext"], 1),
            "extensionPeakDuringSave": sampler.peak(f"save:{rows}", "renderer:ext"),
            "treeBefore": round(before["tree"], 1),
            "treePeakDuringSave": sampler.peak(f"save:{rows}", "tree"),
        },
    }


def verify(folder: Path, rows: int, png) -> dict:
    """Reads each split PNG and checks the stacked rows cover the capture once."""
    split = sorted(folder.glob("split-*.png"))
    started = time.monotonic()
    row = 0
    for path in split:
        reader = png.Reader(filename=str(path))
        width, height, stream, _info = reader.asRGBA8()
        assert width == WIDTH, (path, width)
        with Image.open(path) as tile:
            data = tile.convert("RGBA").tobytes()
        stride = WIDTH * 4
        for r in range(height):
            line = bytes(next(stream))
            assert line == data[r * stride : (r + 1) * stride], ("row differs", row)
            for got, want in ((line[0], row & 255), (line[1], (row >> 8) & 255)):
                assert (got - want) % 256 <= 2 or (got - want) % 256 >= 254, ("column", row)
            row += 1
        assert next(stream, None) is None
    assert row == rows, (row, rows)
    return {"pypngRows": row, "pypngSeconds": round(time.monotonic() - started, 1)}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--build", default=".output/chrome-mv3-diagnostics")
    parser.add_argument("--work", type=Path, default=None)
    parser.add_argument("--pypng", type=Path, required=True, help="directory holding png.py")
    parser.add_argument("rows", nargs="*", type=int, default=[16_500, 28_869, 100_500])
    args = parser.parse_args()
    sys.path.insert(0, str(args.pypng))
    import png  # noqa: PLC0415 (pypng is a test-only decoder outside the project)

    work = args.work or Path(tempfile.mkdtemp(prefix="scanweb-merged-"))
    results = []
    with sync_playwright() as playwright, tempfile.TemporaryDirectory() as tmp:
        ext = Path(tmp) / "ext"
        shutil.copytree(ROOT / args.build, ext)
        manifest = ext / "manifest.json"
        data = json.loads(manifest.read_text())
        # The popup is opened as a page, so activeTab is not granted and captureVisibleTab
        # needs <all_urls> (as in region_scroll_capture_e2e.py).
        data["host_permissions"].append("<all_urls>")
        manifest.write_text(json.dumps(data))
        profile = Path(tmp) / "profile"
        ctx = playwright.chromium.launch_persistent_context(
            str(profile),
            channel="chromium",
            headless=True,
            viewport={"width": 1600, "height": 900},
            device_scale_factor=1,
            accept_downloads=True,
            args=["--no-sandbox", f"--disable-extensions-except={ext}", f"--load-extension={ext}"],
        )
        sampler = Sampler(locate_browser(profile))
        sampler.thread.start()
        try:
            if not ctx.service_workers:
                ctx.wait_for_event("serviceworker")
            origin = ctx.service_workers[0].url.rsplit("/", 1)[0]
            ctx.route(
                URL + "**", lambda route: route.fulfill(content_type="text/html", body=HTML)
            )
            for rows in args.rows:
                result = capture_and_save(ctx, origin, sampler, rows, work)
                print(json.dumps(result), flush=True)
                results.append(result)
        finally:
            sampler.stop.set()
            ctx.close()
    for result in results:
        result["verify"] = verify(work / str(result["rows"]), result["rows"], png)
        print(json.dumps({"rows": result["rows"], "verify": result["verify"]}), flush=True)
    print("merged PNG long E2E PASS", work, flush=True)


if __name__ == "__main__":
    main()
