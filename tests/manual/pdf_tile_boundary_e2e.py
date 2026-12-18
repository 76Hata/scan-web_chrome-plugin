"""PDF page and tile edges of a wide scroll capture, in every quality preset.

Captures a synthetic conversation at a 1920 px wide viewport, saves the lossless split PNGs as the
reference, then saves one PDF per preset and checks:

* the drawImage calls of the page canvases: output rows are covered once, source rows continue
  from tile to tile and from page to page, and the pages add up to the captured rows;
* the drawImage calls of the canvases that read the rows around each page break (the ones whose
  context is created with willReadFrequently): one per break, source rows copied at their size
  and no taller than the search range;
* the PDF: page count, A4 portrait page boxes on every page including the last, the image placed
  at the paper width from the 10mm top margin at the source aspect ratio and ending at least 10mm
  above the bottom edge, embedded image sizes, that no
  output row is blank where the reference has content (a blank row is the visible form of a
  tile-edge gap), and that every page matches the reference at no vertical offset better than at
  an offset of one output row.

The error around a tile edge is not compared with the rest of the page: for noise content it varies
with the interpolation phase of each row far more than a one-row defect would change it. The
edges are covered by the drawImage geometry instead.

Requires Playwright's Chromium, numpy, Pillow and pypdf.
"""

from __future__ import annotations

import argparse
import io
import json
import math
import re
import shutil
import tempfile
from hashlib import sha256
from pathlib import Path

import numpy as np
from PIL import Image
from playwright.sync_api import expect, sync_playwright
from pypdf import PdfReader
from pdf_draws import split_draws
from scroll_capture_memory import HTML

ROOT = Path(__file__).resolve().parents[2]
PRESETS = {"compact": 0.75, "balanced": 1.0, "ocr": 1.25}
A4_PT = (595.28, 841.89)
# Every page has a 10mm margin above the image and at least 10mm below it (277mm of content).
MARGIN_PT = 10 * 72 / 25.4
CONTENT_PT = A4_PT[1] - 2 * MARGIN_PT
# jsPDF writes placement numbers with two decimals.
PT_TOLERANCE = 0.011
# Mean error at a one-row offset divided by the aligned error. Aligned pages measure 1.38 or more
# and a page shifted by one row measures 0.59 or less, over the three presets at widths 900 and 1920.
SHIFT_MARGIN = 1.2
# Part of a full page searched above the fixed break for a blank band.
SEARCH_RATIO = 0.2

RECORD_DRAWS = """() => {
  const proto = OffscreenCanvasRenderingContext2D.prototype;
  if (!proto.__scanwebDrawImage) proto.__scanwebDrawImage = proto.drawImage;
  const original = proto.__scanwebDrawImage;
  const ids = new WeakMap();
  const searches = new WeakSet();
  let created = 0;
  window.__pdfDraws = [];
  const canvasProto = OffscreenCanvas.prototype;
  if (!canvasProto.__scanwebGetContext) canvasProto.__scanwebGetContext = canvasProto.getContext;
  const getContext = canvasProto.__scanwebGetContext;
  canvasProto.getContext = function (type, options) {
    if (options && options.willReadFrequently) searches.add(this);
    return getContext.call(this, type, options);
  };
  proto.drawImage = function (image, ...args) {
    if (!ids.has(this.canvas)) ids.set(this.canvas, created++);
    window.__pdfDraws.push({
      canvas: ids.get(this.canvas),
      search: searches.has(this.canvas),
      canvasWidth: this.canvas.width,
      canvasHeight: this.canvas.height,
      imageHeight: image.height,
      args,
    });
    return original.call(this, image, ...args);
  };
}"""


def js_round(value: float) -> int:
    return math.floor(value + 0.5)


def rows_per_page(width: int) -> int:
    """Source rows on a full A4 page: the most rows whose height at the paper width fits 277mm."""
    return max(1, math.floor(CONTENT_PT * width / A4_PT[0]))


def check_draws(draws: list[dict], tiles: list[dict], scale: float, width: int, total: int):
    """Geometry of the recorded drawImage calls for one saved PDF; returns the canvas count."""
    tops, top = [], 0
    for tile in tiles:
        tops.append(top)
        top += tile["height"]
    step = rows_per_page(width)
    page_rows = [min(step, total - start) for start in range(0, total, step)]
    canvases: dict[int, list[dict]] = {}
    searches: dict[int, list[dict]] = {}
    for draw in draws:
        (searches if draw["search"] else canvases).setdefault(draw["canvas"], []).append(draw)
    assert len(canvases) == len(page_rows), (len(canvases), len(page_rows))
    assert len(searches) == len(page_rows) - 1, (len(searches), len(page_rows))
    window_rows = max(3, math.floor(step * SEARCH_RATIO)) + 3
    for calls in searches.values():
        row = 0
        for call in calls:
            sx, sy, sw, sh, dx, dy, dw, dh = call["args"]
            assert (sx, sw, dx, dw, dy, dh) == (0, width, 0, width, row, sh), call
            assert call["canvasWidth"] == width and call["canvasHeight"] <= window_rows, call
            row += sh
        assert row == calls[0]["canvasHeight"], ("window rows are not covered", calls)
    cursor = 0
    for number, (_, calls) in enumerate(sorted(canvases.items())):
        out_width = js_round(width * scale)
        out_height = js_round(page_rows[number] * scale)
        row = 0
        page_start = cursor
        for call in calls:
            sx, sy, sw, sh, dx, dy, dw, dh = call["args"]
            assert (sx, sw, dx, dw) == (0, width, 0, out_width), call
            assert (call["canvasWidth"], call["canvasHeight"]) == (out_width, out_height), call
            index = next(i for i, t in enumerate(tops) if t <= cursor < t + tiles[i]["height"])
            assert call["imageHeight"] == tiles[index]["height"], (index, call)
            assert sy == cursor - tops[index] and sy + sh <= tiles[index]["height"], (index, call)
            assert dy == row, ("output rows are not contiguous", number, row, call)
            cursor += sh
            row += dh
        assert cursor - page_start == page_rows[number], (number, cursor, page_start)
        assert row == out_height, ("output rows are not covered", number, row, out_height)
    assert cursor == total, (cursor, total)
    return len(canvases)


def luma(image: Image.Image) -> np.ndarray:
    return np.asarray(image.convert("L"), dtype=np.float32)


def drawn_page_image(page, image_height_pt: float) -> Image.Image:
    """The JPEG that the page's content stream draws, with its page box and placement checked."""
    box = page.mediabox
    assert [float(value) for value in box] == [0, 0, *A4_PT], box
    content = page.get_contents().get_data()
    draws = re.findall(
        rb"([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+cm\s*/([^\s/]+)\s+Do",
        content,
    )
    _header, (matrix, name) = split_draws(draws, PT_TOLERANCE)
    a, b, c, d, e, f = (float(value) for value in matrix)
    assert abs(a - A4_PT[0]) <= PT_TOLERANCE, matrix
    assert abs(d - image_height_pt) <= PT_TOLERANCE, (matrix, image_height_pt)
    assert d <= CONTENT_PT + PT_TOLERANCE, (matrix, image_height_pt)
    assert b == c == e == 0, matrix
    assert abs(f + d - (A4_PT[1] - MARGIN_PT)) <= PT_TOLERANCE, matrix
    assert f >= MARGIN_PT - PT_TOLERANCE, matrix
    xobject = page["/Resources"]["/XObject"]["/" + name.decode()].get_object()
    assert xobject["/Filter"] == "/DCTDecode", xobject.get("/Filter")
    return Image.open(io.BytesIO(xobject.get_data()))


def check_pdf(path: Path, reference: np.ndarray, tiles: list[dict], scale: float):
    total, width = reference.shape
    reader = PdfReader(path)
    step = rows_per_page(width)
    page_tops = list(range(0, total, step))
    assert len(reader.pages) == len(page_tops), (len(reader.pages), len(page_tops))
    out_width = js_round(width * scale)
    worst_margin = math.inf
    for page, page_top in zip(reader.pages, page_tops, strict=True):
        rows = min(step, total - page_top)
        out_height = js_round(rows * scale)
        with drawn_page_image(page, rows * A4_PT[0] / width) as embedded:
            assert embedded.size == (out_width, out_height), (embedded.size, out_width, out_height)
            actual = luma(embedded)
        expected = reference[page_top : page_top + rows]
        if scale != 1.0:
            expected = np.asarray(
                Image.fromarray(expected).resize((out_width, out_height), Image.BILINEAR)
            )
        expected = expected.astype(np.float32)
        blank = (actual.mean(axis=1) >= 250) & (expected.mean(axis=1) < 240)
        assert not blank.any(), ("blank output rows", page_top, np.flatnonzero(blank).tolist())
        aligned = float(np.abs(actual - expected).mean())
        for shift in (-1, 1):
            moved = (
                np.abs(actual[shift:] - expected[:-shift]).mean()
                if shift > 0
                else np.abs(actual[:shift] - expected[-shift:]).mean()
            )
            margin = float(moved) / aligned
            worst_margin = min(worst_margin, margin)
            assert margin >= SHIFT_MARGIN, ("page is vertically offset", page_top, shift, margin)
    return {"pages": len(reader.pages), "minShiftMargin": round(worst_margin, 2)}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build", default=".output/chrome-mv3-diagnostics")
    parser.add_argument("--turns", default=120, type=int)
    parser.add_argument("--width", default=1920, type=int)
    args = parser.parse_args()
    build = Path(args.build)
    if not build.is_absolute():
        build = ROOT / build
    html = HTML.replace("__N__", str(args.turns))
    with sync_playwright() as playwright, tempfile.TemporaryDirectory() as temp:
        extension = Path(temp) / "ext"
        shutil.copytree(build, extension)
        manifest = extension / "manifest.json"
        data = json.loads(manifest.read_text())
        data["host_permissions"].append("<all_urls>")
        manifest.write_text(json.dumps(data))
        ctx = playwright.chromium.launch_persistent_context(
            str(Path(temp) / "profile"),
            channel="chromium",
            headless=True,
            viewport={"width": args.width, "height": 641},
            accept_downloads=True,
            args=[
                "--no-sandbox",
                f"--disable-extensions-except={extension}",
                f"--load-extension={extension}",
            ],
        )
        worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
        origin = worker.url.rsplit("/", 1)[0]
        ctx.route(
            "https://chatgpt.com/**",
            lambda route: route.fulfill(status=200, content_type="text/html", body=html),
        )
        target = ctx.pages[0]
        target.goto("https://chatgpt.com/c/pdf-tile-boundary")
        tab = worker.evaluate(
            "async () => (await chrome.tabs.query({active: true, currentWindow: true}))[0].id"
        )
        gui = ctx.new_page()
        gui.goto(f"{origin}/scroll-capture.html#{tab}:{sha256(target.url.encode()).hexdigest()}")
        gui.reload()
        gui.locator("#start").click()
        expect(gui.locator("#json")).to_be_enabled(timeout=900_000)
        report = json.loads(gui.locator("#result").inner_text())
        assert report["status"] == "complete", report.get("status")
        tiles = report["tiles"]
        width = tiles[0]["width"]
        total = sum(tile["height"] for tile in tiles)
        assert width == args.width and len(tiles) >= 2, (width, len(tiles))
        print(f"capture: {total} rows, width {width}, {len(tiles)} tiles", flush=True)

        downloads: list = []
        gui.on("download", lambda item: downloads.append(item))
        gui.locator('input[name="file-format"][value="png"]').check()
        gui.locator("#png-format").select_option("split")
        gui.locator("#save").click()
        expect(gui.locator("#save")).to_be_enabled(timeout=300_000)
        while len(downloads) < len(tiles):
            gui.wait_for_timeout(200)
        reference = np.concatenate(
            [luma(Image.open(item.path())) for item in downloads[: len(tiles)]]
        )
        assert reference.shape == (total, width), reference.shape

        gui.evaluate(RECORD_DRAWS)
        gui.locator('input[name="file-format"][value="pdf"]').check()
        for name, scale in PRESETS.items():
            gui.evaluate("() => { window.__pdfDraws = []; }")
            start = len(downloads)
            gui.locator(f'input[name="quality"][value="{name}"]').check()
            gui.locator("#save").click()
            expect(gui.locator("#save")).to_be_enabled(timeout=600_000)
            while len(downloads) < start + 1:
                gui.wait_for_timeout(200)
            assert downloads[start].suggested_filename.endswith(".pdf")
            exported = json.loads(gui.locator("#result").inner_text())["export"]
            assert exported["pdf"]["status"] == "saved", exported
            canvases = check_draws(gui.evaluate("() => window.__pdfDraws"), tiles, scale, width, total)
            summary = check_pdf(downloads[start].path(), reference, tiles, scale)
            assert summary["pages"] == canvases == exported["pdf"]["pages"], (summary, exported)
            print(f"{name}: draw geometry and PDF edges PASS {summary}", flush=True)
        ctx.close()
    print("pdf tile boundary PASS", flush=True)


if __name__ == "__main__":
    main()
