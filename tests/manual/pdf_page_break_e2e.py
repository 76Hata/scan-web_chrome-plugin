"""Page breaks of A4 PDFs at blank rows, on a ChatGPT-like conversation in three themes.

For each theme (white, coloured background, dark mode) the conversation of
scroll_capture_chat_e2e.py is captured at device pixel ratio 1.5 through the scroll-capture
result page, the lossless split PNGs are saved as the reference, and PDFs are saved:

* partial selection (OPFS tiles): from the result page, in every quality preset for the white
  theme and in the balanced preset for the other themes;
* full page and rectangle (one image): the reference is stored as a capture record and saved
  from preview.html in the balanced preset.

A noise image without blank rows is saved from preview.html as well.

Every PDF is checked page by page: the A4 portrait box, the image at the paper width from the
10mm top margin and ending at least 10mm above the bottom edge, the source rows of the page read
back from the image height, the rows adding up to the image, each page matching the reference at
its rows better than one output row higher or lower (a lost or repeated row would shift it), and
the page length between the search range and the 277mm content height. A break away from the fixed position must fall between two rows that are one colour
across the image in the reference. The fixed positions of the same image are checked against the
reference too: a fixed position on a row with content is a split that the fixed layout makes.

Requires Playwright's Chromium, numpy, Pillow and pypdf.
"""

from __future__ import annotations

import argparse
import base64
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
from scroll_capture_chat_e2e import PAGE, joined

ROOT = Path(__file__).resolve().parents[2]
A4_PT = (595.28, 841.89)
# Every page has a 10mm margin above the image and at least 10mm below it (277mm of content).
MARGIN_PT = 10 * 72 / 25.4
CONTENT_PT = A4_PT[1] - 2 * MARGIN_PT
# jsPDF writes placement numbers with two decimals.
PT_TOLERANCE = 0.011
SEARCH_RATIO = 0.2
SHIFT_MARGIN = 1.2
PRESETS = {"compact": 0.75, "balanced": 1.0, "ocr": 1.25}
THEMES = {
    "white": "",
    "coloured": "body{background:#fdf6e3}.bubble{background:#eee8d5}",
    "dark": (
        "body{background:#212121;color:#ececec}.bubble{background:#303030}"
        "th,td{border-color:#444}hr{border-top-color:#444}"
    ),
}
WEIGHTS = np.array([0.299, 0.587, 0.114], dtype=np.float32)

SEED = """async ({ id, mode, width, height, url }) => {
  const key = 'scanweb.captures';
  const store = (await chrome.storage.local.get(key))[key] || {};
  store[id] = {
    id, tabId: 1, url: 'https://example.test/break', title: `page-break-${mode}`,
    capturedAt: new Date().toISOString(), mode, width, height, imageDataUrl: url,
  };
  await chrome.storage.local.set({ [key]: store });
}"""


def js_round(value: float) -> int:
    return math.floor(value + 0.5)


def page_rows(width: int) -> int:
    return max(1, math.floor(CONTENT_PT * width / A4_PT[0]))


def one_colour_rows(reference: np.ndarray) -> np.ndarray:
    """Rows whose pixels are one colour across the whole image (within 16 per channel)."""
    spread = reference.max(axis=1).astype(np.int16) - reference.min(axis=1).astype(np.int16)
    return (spread <= 16).all(axis=1)


def pdf_pages(path: Path, width: int) -> list[tuple[int, np.ndarray]]:
    """Source rows and embedded image (luma) of each page, with box and placement checked."""
    pages = []
    for number, page in enumerate(PdfReader(path).pages):
        box = [float(value) for value in page.mediabox]
        assert box == [0, 0, *A4_PT], (number, box)
        draws = re.findall(
            rb"([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+cm\s*/([^\s/]+)\s+Do",
            page.get_contents().get_data(),
        )
        _header, (matrix, name) = split_draws(draws, PT_TOLERANCE)
        a, b, c, d, e, f = (float(value) for value in matrix)
        rows = round(d * width / A4_PT[0])
        assert abs(a - A4_PT[0]) <= PT_TOLERANCE, (number, matrix)
        assert abs(d - rows * A4_PT[0] / width) <= PT_TOLERANCE, (number, d)
        assert d <= CONTENT_PT + PT_TOLERANCE, (number, d)
        assert b == c == e == 0, (number, matrix)
        assert abs(f + d - (A4_PT[1] - MARGIN_PT)) <= PT_TOLERANCE, (number, matrix)
        assert f >= MARGIN_PT - PT_TOLERANCE, (number, matrix)
        xobject = page["/Resources"]["/XObject"]["/" + name.decode()].get_object()
        with Image.open(io.BytesIO(xobject.get_data())) as embedded:
            pages.append((rows, np.asarray(embedded.convert("RGB"), dtype=np.float32) @ WEIGHTS))
    return pages


def fixed_splits(reference: np.ndarray) -> int:
    """Fixed page positions of the image that fall on a row with content."""
    total, width = reference.shape[:2]
    uniform = one_colour_rows(reference)
    step = page_rows(width)
    return sum(1 for cut in range(step, total, step) if not (uniform[cut - 1] and uniform[cut]))


def check_pdf(path: Path, reference: np.ndarray, scale: float, shared_edges: bool) -> dict:
    """Checks one PDF against the reference image; returns the break counts."""
    total, width = reference.shape[:2]
    step = page_rows(width)
    search = max(3, math.floor(step * SEARCH_RATIO))
    uniform = one_colour_rows(reference)
    luma = reference.astype(np.float32) @ WEIGHTS
    out_width = js_round(width * scale)
    y_scale = js_round(total * scale) / total
    pages = pdf_pages(path, width)
    assert sum(rows for rows, _ in pages) == total, (sum(rows for rows, _ in pages), total)
    moved = fixed = fixed_on_content = 0
    worst_margin = math.inf
    top = 0
    for number, (rows, actual) in enumerate(pages):
        assert rows <= step, (number, rows, step)
        if shared_edges:
            out_height = max(1, js_round((top + rows) * y_scale) - js_round(top * y_scale))
        else:
            out_height = max(1, js_round(rows * scale))
        assert actual.shape == (out_height, out_width), (number, actual.shape, out_height)
        if number < len(pages) - 1:
            assert rows >= step - search, (number, rows, step - search)
            cut = top + rows
            if rows == step:
                fixed += 1
                fixed_on_content += not (uniform[cut - 1] and uniform[cut])
            else:
                moved += 1
                if not (uniform[cut - 1] and uniform[cut]):
                    keep = Path(tempfile.gettempdir()) / "scanweb-e2e-pagebreak"
                    keep.mkdir(exist_ok=True)
                    crop = reference[max(0, cut - 60) : cut + 60]
                    Image.fromarray(crop).save(keep / f"break-{cut}.png")
                    raise AssertionError(("break on a row with content", cut, str(keep)))
        expected = luma[top : top + rows]
        if out_height != rows:
            expected = np.asarray(
                Image.fromarray(expected).resize((out_width, out_height), Image.BILINEAR),
                dtype=np.float32,
            )
        if out_height > 2 and expected.std() > 4:
            aligned = float(np.abs(actual - expected).mean())
            for shift in (-1, 1):
                if shift > 0:
                    moved_error = np.abs(actual[shift:] - expected[:-shift]).mean()
                else:
                    moved_error = np.abs(actual[:shift] - expected[-shift:]).mean()
                margin = float(moved_error) / max(aligned, 1e-6)
                worst_margin = min(worst_margin, margin)
                assert margin >= SHIFT_MARGIN, ("page is vertically offset", number, shift, margin)
        top += rows
    return {
        "pages": len(pages),
        "movedBreaks": moved,
        "fixedBreaks": fixed,
        "fixedBreaksOnContent": fixed_on_content,
        "minShiftMargin": round(worst_margin, 2),
    }


def data_url(image: Image.Image) -> str:
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode()


def save_from_preview(ctx, origin, worker, capture_id, mode, image: Image.Image) -> Path:
    worker.evaluate(
        SEED,
        {
            "id": capture_id,
            "mode": mode,
            "width": image.width,
            "height": image.height,
            "url": data_url(image),
        },
    )
    page = ctx.new_page()
    page.goto(f"{origin}/preview.html?id={capture_id}")
    expect(page.locator(".preview-pane img")).to_be_visible(timeout=60_000)
    expect(page.locator("button.primary")).to_be_enabled(timeout=60_000)
    page.locator('input[name="format"][value="pdf"]').check()
    page.locator('input[name="preset"][value="balanced"]').check()
    page.locator('input[name="destination"]').nth(1).check()
    with page.expect_download(timeout=300_000) as saved:
        page.locator("button.primary").click()
    path = Path(saved.value.path())
    expect(page.locator("button.primary")).to_be_enabled(timeout=60_000)
    page.close()
    return path


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build", default=".output/chrome-mv3-diagnostics")
    parser.add_argument("themes", nargs="*", default=list(THEMES))
    args = parser.parse_args()
    build = Path(args.build)
    if not build.is_absolute():
        build = ROOT / build
    results = {}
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
        worker = (
            ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
        )
        origin = worker.url.rsplit("/", 1)[0]
        pages = {
            name: PAGE.replace("</style>", css + "</style>", 1) for name, css in THEMES.items()
        }
        ctx.route(
            "https://chatgpt.com/**",
            lambda route: route.fulfill(
                status=200,
                content_type="text/html",
                body=pages.get(route.request.url.rsplit("-", 1)[-1], pages["white"]),
            ),
        )
        target = ctx.pages[0]
        target.goto("https://chatgpt.com/c/break-white")
        tab = worker.evaluate(
            "async () => (await chrome.tabs.query({active: true, currentWindow: true}))[0].id"
        )
        gui = ctx.new_page()
        for theme in args.themes:
            target.goto(f"https://chatgpt.com/c/break-{theme}")
            target.evaluate("document.fonts.ready")
            target.wait_for_timeout(1500)
            gui.goto(
                f"{origin}/scroll-capture.html#{tab}:{sha256(target.url.encode()).hexdigest()}"
            )
            gui.reload()
            gui.locator("#start").click()
            expect(gui.locator("#json")).to_be_enabled(timeout=300_000)
            report = json.loads(gui.locator("#result").inner_text())
            assert report["status"] == "complete", (
                theme,
                report.get("status"),
                report.get("reasons"),
            )
            downloads: list = []

            def on_download(item, downloads=downloads):
                downloads.append(item)

            gui.on("download", on_download)
            gui.locator('input[name="file-format"][value="png"]').check()
            gui.locator("#png-format").select_option("split")
            gui.locator("#save").click()
            expect(gui.locator("#save")).to_be_enabled(timeout=300_000)
            while len(downloads) < len(report["tiles"]):
                gui.wait_for_timeout(200)
            image = joined([item.path() for item in downloads[: len(report["tiles"])]])
            reference = np.asarray(image)
            background = reference[0, 0].tolist()
            summary = {
                "rows": reference.shape[0],
                "width": reference.shape[1],
                "background": background,
                "fixedLayoutSplits": fixed_splits(reference),
            }
            gui.locator('input[name="file-format"][value="pdf"]').check()
            for preset, scale in PRESETS.items():
                if theme != "white" and preset != "balanced":
                    continue
                start = len(downloads)
                gui.locator(f'input[name="quality"][value="{preset}"]').check()
                gui.locator("#save").click()
                expect(gui.locator("#save")).to_be_enabled(timeout=600_000)
                while len(downloads) < start + 1:
                    gui.wait_for_timeout(200)
                exported = json.loads(gui.locator("#result").inner_text())["export"]
                assert exported["pdf"]["status"] == "saved", exported
                checked = check_pdf(Path(downloads[start].path()), reference, scale, False)
                assert checked["pages"] == exported["pdf"]["pages"], (checked, exported)
                summary[f"tiles:{preset}"] = checked
            gui.remove_listener("download", on_download)
            for mode in ("full", "region"):
                path = save_from_preview(ctx, origin, worker, f"break-{theme}-{mode}", mode, image)
                summary[f"{mode}:balanced"] = check_pdf(path, reference, 1.0, True)
            moved = sum(v["movedBreaks"] for k, v in summary.items() if ":" in k)
            assert moved > 0, ("no break moved", theme, summary)
            results[theme] = summary
            print(theme, json.dumps(summary), flush=True)

        rng = np.random.default_rng(7)
        noise = np.where(rng.random((6000, 800)) < 0.2, 30, 245).astype(np.uint8)
        noise_rgb = np.repeat(noise[:, :, None], 3, axis=2)
        path = save_from_preview(
            ctx, origin, worker, "break-noise", "full", Image.fromarray(noise_rgb)
        )
        checked = check_pdf(path, noise_rgb, 1.0, True)
        assert checked["movedBreaks"] == 0 and checked["fixedBreaks"] == checked["pages"] - 1, (
            checked
        )
        results["noise"] = checked
        print("noise", json.dumps(checked), flush=True)
        ctx.close()
    print("pdf page break PASS", flush=True)


if __name__ == "__main__":
    main()
