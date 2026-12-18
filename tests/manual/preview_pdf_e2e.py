"""Seed tall preview captures and save A4 portrait PDFs without a full-height canvas.

For a full-page record and a rectangle record, saves one PDF per quality preset and checks:

* telemetry: page count, row coverage, and peakPagePixels < fullExportPixels;
* the PDF: every page, the last included, is A4 portrait (595.28 x 841.89 pt); each page draws
  one JPEG at the paper width from the 10mm top margin at the aspect ratio of its rows, ending at
  least 10mm above the bottom edge; the rows are read back from the image height; the rows add up
  to the image, no page is longer than the 277mm content height or shorter than the page break
  search allows; the embedded image sizes follow the quality scale;
  compact and OCR pages are grayscale;
* page edges: each page image matches its source rows, resized to the page image, at no
  vertical offset better than at an offset of one output row, so no row is dropped or repeated
  at a page break.

The seeded rows follow two incommensurate sine waves, so neighbouring rows differ and a one-row
shift is measurable after JPEG compression and resampling.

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
from pathlib import Path

import numpy as np
from PIL import Image
from playwright.sync_api import expect, sync_playwright
from pypdf import PdfReader
from pdf_draws import assert_pdf_headers, split_draws

ROOT = Path(__file__).resolve().parents[2]
WIDTH = 800
PRESETS = {"compact": (0.75, True), "balanced": (1.0, False), "ocr": (1.25, True)}
A4_PT = (595.28, 841.89)
# Every page has a 10mm margin above the image and at least 10mm below it (277mm of content).
MARGIN_PT = 10 * 72 / 25.4
CONTENT_PT = A4_PT[1] - 2 * MARGIN_PT
# jsPDF writes placement numbers with two decimals.
PT_TOLERANCE = 0.011
SHIFT_MARGIN = 1.2
SEARCH_RATIO = 0.2


def js_round(value: float) -> int:
    return math.floor(value + 0.5)


def row_rgb(height: int) -> np.ndarray:
    """RGB of each seeded row, the same formula as SEED below."""
    y = np.arange(height, dtype=np.float64)
    v = np.floor(128 + 60 * np.sin(2 * math.pi * y / 9.7) + 50 * np.sin(2 * math.pi * y / 23.3 + 1))
    return np.stack([v, 255 - v, np.full_like(v, 128)], axis=1).astype(np.uint8)


SEED = """async ({ id, mode, width, height }) => {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('no_context');
  for (let y = 0; y < height; y += 1) {
    const v = Math.floor(
      128 + 60 * Math.sin((2 * Math.PI * y) / 9.7) + 50 * Math.sin((2 * Math.PI * y) / 23.3 + 1),
    );
    ctx.fillStyle = `rgb(${v}, ${255 - v}, 128)`;
    ctx.fillRect(0, y, width, 1);
  }
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error ?? new Error('data_url'));
    reader.readAsDataURL(blob);
  });
  const key = 'scanweb.captures';
  const store = (await chrome.storage.local.get(key))[key] || {};
  store[id] = {
    id,
    tabId: 1,
    url: 'https://example.test/tall',
    title: `tall-preview-pdf-${mode}`,
    capturedAt: new Date().toISOString(),
    mode,
    width,
    height,
    imageDataUrl: dataUrl,
  };
  await chrome.storage.local.set({ [key]: store });
}"""


def page_images(path: Path, scale: float, height: int):
    """Embedded JPEG and source rows of each page, with the page box and the placement checked.

    A page's rows in the scaled raster run between its rounded top and bottom edges.
    """
    reader = PdfReader(path)
    out_width = js_round(WIDTH * scale)
    y_scale = js_round(height * scale) / height
    images, page_rows = [], []
    top = 0
    for number, page in enumerate(reader.pages):
        box = [float(value) for value in page.mediabox]
        assert box == [0, 0, *A4_PT], (number, box)
        content = page.get_contents().get_data()
        draws = re.findall(
            rb"([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+cm\s*/([^\s/]+)\s+Do",
            content,
        )
        _header, (matrix, name) = split_draws(draws, PT_TOLERANCE)
        a, b, c, d, e, f = (float(value) for value in matrix)
        rows = round(d * WIDTH / A4_PT[0])
        out_height = max(1, js_round((top + rows) * y_scale) - js_round(top * y_scale))
        assert abs(a - A4_PT[0]) <= PT_TOLERANCE, (number, matrix)
        assert abs(d - rows * A4_PT[0] / WIDTH) <= PT_TOLERANCE, (number, matrix)
        assert d <= CONTENT_PT + PT_TOLERANCE, (number, matrix)
        assert b == c == e == 0, (number, matrix)
        assert abs(f + d - (A4_PT[1] - MARGIN_PT)) <= PT_TOLERANCE, (number, matrix)
        assert f >= MARGIN_PT - PT_TOLERANCE, (number, matrix)
        xobject = page["/Resources"]["/XObject"]["/" + name.decode()].get_object()
        assert xobject["/Filter"] == "/DCTDecode", xobject.get("/Filter")
        with Image.open(io.BytesIO(xobject.get_data())) as embedded:
            assert embedded.size == (out_width, out_height), (number, embedded.size)
            images.append(np.asarray(embedded.convert("RGB"), dtype=np.float32))
        page_rows.append(rows)
        top += rows
    assert top == height, (top, height)
    full = max(1, math.floor(CONTENT_PT * WIDTH / A4_PT[0]))
    assert all(rows <= full for rows in page_rows), page_rows
    assert all(rows >= full - math.floor(full * SEARCH_RATIO) for rows in page_rows[:-1]), page_rows
    return images, page_rows


def check_rows(
    images: list[np.ndarray], page_rows: list[int], reference: np.ndarray, grayscale: bool
) -> dict:
    """Each page image against its source rows resized to the page image, page by page."""
    weights = np.array([0.299, 0.587, 0.114], dtype=np.float32)
    worst_margin = math.inf
    chromas = []
    top = 0
    for number, (image, rows) in enumerate(zip(images, page_rows, strict=True)):
        out_height, out_width = image.shape[:2]
        expected_rgb = np.asarray(
            Image.fromarray(reference[top : top + rows]).resize(
                (out_width, out_height), Image.BILINEAR
            ),
            dtype=np.float32,
        )
        expected = expected_rgb @ weights
        actual = image @ weights
        aligned = float(np.abs(actual - expected).mean())
        if out_height > 1:
            for shift in (-1, 1):
                if shift > 0:
                    moved = np.abs(actual[shift:] - expected[:-shift])
                else:
                    moved = np.abs(actual[:shift] - expected[-shift:])
                margin = float(moved.mean()) / max(aligned, 1e-6)
                worst_margin = min(worst_margin, margin)
                assert margin >= SHIFT_MARGIN, ("page is vertically offset", number, shift, margin)
        chroma = float(np.abs(image[..., 0] - image[..., 1]).mean())
        chromas.append(chroma)
        if grayscale:
            assert chroma < 3, ("grayscale page has colour", number, chroma)
        else:
            assert chroma > 20, ("colour page lost its colour", number, chroma)
        top += rows
    return {
        "minShiftMargin": round(worst_margin, 2),
        "chromaRG": [round(min(chromas), 2), round(max(chromas), 2)],
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build", default=".output/chrome-mv3-diagnostics")
    parser.add_argument("--height", default=30_000, type=int)
    args = parser.parse_args()
    build = Path(args.build)
    if not build.is_absolute():
        build = ROOT / build
    reference = np.repeat(row_rgb(args.height)[:, None, :], WIDTH, axis=1)
    with sync_playwright() as playwright, tempfile.TemporaryDirectory() as temp:
        ext = Path(temp) / "ext"
        shutil.copytree(build, ext)
        manifest = ext / "manifest.json"
        data = json.loads(manifest.read_text())
        data["host_permissions"].append("<all_urls>")
        manifest.write_text(json.dumps(data))
        ctx = playwright.chromium.launch_persistent_context(
            str(Path(temp) / "profile"),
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
            ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
        )
        origin = worker.url.rsplit("/", 1)[0]
        for mode in ("full", "region"):
            capture_id = f"preview-pdf-a4-{mode}"
            worker.evaluate(
                SEED, {"id": capture_id, "mode": mode, "width": WIDTH, "height": args.height}
            )
            page = ctx.new_page()
            page.goto(f"{origin}/preview.html?id={capture_id}")
            expect(page.locator(".preview-pane img")).to_be_visible(timeout=60_000)
            expect(page.locator("button.primary")).to_be_enabled(timeout=60_000)
            expect(page.locator(".header")).to_have_count(0)
            assert page.locator(".controls .preview-heading h1").inner_text() in (
                "キャプチャ確認",
                "Capture preview",
            )
            expect(page.locator("#png-format")).to_have_count(0)
            expect(page.locator("#diagnostic-json")).to_have_count(0)
            # The two-column layout applies above 900px. The old pane stopped at 100vh - 120px.
            page.set_viewport_size({"width": 1280, "height": 800})
            pane = page.locator(".preview-pane").bounding_box()
            heading = page.locator(".preview-heading").bounding_box()
            assert pane and heading, (pane, heading)
            assert pane["y"] < 24, pane
            assert pane["height"] > 800 - 120, pane
            assert heading["x"] >= pane["x"] + pane["width"], (heading, pane)
            page.set_viewport_size({"width": 900, "height": 640})
            page.locator('input[name="format"][value="pdf"]').check()
            page.locator('input[name="destination"]').nth(1).check()
            for preset, (scale, grayscale) in PRESETS.items():
                page.locator(f'input[name="preset"][value="{preset}"]').check()
                with page.expect_download(timeout=300_000) as saved:
                    page.locator("button.primary").click()
                download = saved.value
                assert download.suggested_filename.endswith(".pdf"), download.suggested_filename
                path = download.path()
                assert path is not None
                expect(page.locator("button.primary")).to_be_enabled(timeout=60_000)
                telemetry = page.evaluate(
                    "() => JSON.parse(document.documentElement.dataset.scanwebPdfExport || 'null')"
                )
                assert telemetry is not None, "missing scanwebPdfExport telemetry"
                out_width = js_round(WIDTH * scale)
                out_total = js_round(args.height * scale)
                images, page_rows = page_images(Path(path), scale, args.height)
                assert telemetry["pageCount"] == len(images), (telemetry, len(images))
                assert telemetry["coveredRows"] == out_total, telemetry
                peak = max(out_width * image.shape[0] for image in images)
                assert telemetry["peakPagePixels"] == peak, (telemetry, peak)
                assert telemetry["peakPagePixels"] < telemetry["fullExportPixels"], telemetry
                summary = check_rows(images, page_rows, reference, grayscale)
                assert_pdf_headers(Path(path), f"tall-preview-pdf-{mode}")
                print(
                    f"preview pdf {mode} {preset}:",
                    f"pages={telemetry['pageCount']} A4 all",
                    f"rowsPerPage={sorted(set(page_rows))}",
                    f"peak={telemetry['peakPagePixels']}",
                    f"full={telemetry['fullExportPixels']}",
                    f"bytes={Path(path).stat().st_size}",
                    summary,
                    flush=True,
                )
            page.close()
        ctx.close()
    print("preview pdf A4 PASS", flush=True)


if __name__ == "__main__":
    main()
