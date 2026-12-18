"""Assertions for actual downloads from the shared scrolling capture result page."""

import math
from io import BytesIO

import fitz
from PIL import Image, ImageChops
from playwright.sync_api import Page, expect

A4_PT = (595.28, 841.89)
# Every page has a 10mm margin above the image and at least 10mm below it (277mm of content).
MARGIN_PT = 10 * 72 / 25.4
CONTENT_PT = A4_PT[1] - 2 * MARGIN_PT
# PDF placement is written with two decimals; MuPDF reports it back in floats.
PT_TOLERANCE = 0.02


def assert_export_presets(page: Page, report: dict, *, shared_preview: bool = False) -> None:
    preset_name = "preset" if shared_preview else "quality"
    format_name = "format" if shared_preview else "file-format"
    widths = [tile["width"] for tile in report["tiles"]]
    heights = [tile["height"] for tile in report["tiles"]]
    items = []
    quantization = {}
    split_paths = []

    def on_download(item):
        items.append(item)

    page.on("download", on_download)
    try:
        for preset, scale in (("compact", 0.75), ("balanced", 1), ("ocr", 1.25)):
            page.locator(f'input[name="{preset_name}"][value="{preset}"]').check()
            modes = ("split", "pdf") if shared_preview else ("split", "merged", "pdf")
            for mode in modes:
                items.clear()
                kind = "pdf" if mode == "pdf" else "png"
                page.locator(f'input[name="{format_name}"][value="{kind}"]').check()
                if kind == "png" and not shared_preview:
                    page.locator("#png-format").select_option(mode)
                page.locator("#save").click()
                expect(page.locator("#save")).to_be_enabled(timeout=60000)
                assert len(items) == (len(heights) if mode == "split" else 1)
                if shared_preview and kind == "png":
                    expect(page.locator("#png-format")).to_have_count(0)
                dimensions = []
                for item in items:
                    path = item.path()
                    assert item.suggested_filename.endswith(f".{kind}")
                    with path.open("rb") as stream:
                        assert stream.read(8).startswith(b"%PDF-" if kind == "pdf" else b"\x89PNG\r\n\x1a\n")
                    if kind == "pdf":
                        with fitz.open(path) as pdf:
                            pdf_rows = a4_page_rows(pdf, widths[0], sum(heights))
                            for leaf, page_rows in zip(pdf, pdf_rows, strict=True):
                                data = drawn_a4_image(pdf, leaf, page_rows / widths[0])
                                assert data["ext"] == "jpeg"
                                with Image.open(BytesIO(data["image"])) as jpeg:
                                    dimensions.append(jpeg.size)
                                    assert_colors(jpeg, preset, tolerance=3)
                                    quantization.setdefault(preset, sum(jpeg.quantization[0]))
                    else:
                        with Image.open(path) as png:
                            dimensions.append(png.size)
                            assert_colors(png, preset, tolerance=0)
                if mode == "split":
                    expected = [
                        (scaled(w, scale), scaled(h, scale))
                        for w, h in zip(widths, heights, strict=True)
                    ]
                elif mode == "merged":
                    expected = [(scaled(widths[0], scale), scaled(sum(heights), scale))]
                else:
                    expected = [
                        (scaled(widths[0], scale), max(1, scaled(rows, scale)))
                        for rows in pdf_rows
                    ]
                assert dimensions == expected, (preset, mode, dimensions, expected)
                if preset == "balanced" and mode == "split":
                    split_paths = [item.path() for item in items]
                if preset == "balanced" and mode == "merged":
                    assert_merged_equals_split(items[0].path(), split_paths)
                print(preset, mode, dimensions, "PASS", flush=True)
    finally:
        page.remove_listener("download", on_download)
    assert quantization["compact"] > quantization["balanced"] > quantization["ocr"], quantization
    print("PDF JPEG luminance quantization", quantization, "PASS", flush=True)


def scaled(value, scale):
    return int(value * scale + 0.5)


def png_size(path) -> tuple[int, int]:
    """Width and height from the IHDR chunk, without decoding the image."""
    with open(path, "rb") as stream:
        head = stream.read(24)
    assert head[:8] == b"\x89PNG\r\n\x1a\n" and head[12:16] == b"IHDR", head[:16]
    return int.from_bytes(head[16:20], "big"), int.from_bytes(head[20:24], "big")


def split_merged(items: list, width: int, height: int) -> tuple:
    """The one download that is width x height (the merged PNG) and the others in order.

    Downloads started with chrome.downloads report a generated name, so the merged PNG is
    told apart by its size.
    """
    merged = [item for item in items if png_size(item.path()) == (width, height)]
    split = [item for item in items if item not in merged]
    assert len(merged) == 1, [png_size(item.path()) for item in items]
    return merged[0], split


def assert_merged_equals_split(merged, split: list) -> None:
    """The merged PNG holds the split PNGs top to bottom, pixel for pixel (balanced quality)."""
    with Image.open(merged) as whole:
        whole = whole.convert("RGBA")
        top = 0
        for path in split:
            with Image.open(path) as part:
                part = part.convert("RGBA")
                band = whole.crop((0, top, whole.width, top + part.height))
                assert band.size == part.size, (band.size, part.size)
                assert ImageChops.difference(band, part).getbbox() is None, (path, top)
                top += part.height
        assert top == whole.height, (top, whole.size)
    print("merged PNG equals the split PNGs", flush=True)


def a4_page_rows(pdf, width: int, total: int) -> list[int]:
    """Source rows of each page, read back from the height of the image it draws.

    A full page holds the most rows whose height at the paper width fits the 277mm content
    height; a page ends earlier, by at most a fifth of that, when it ends at a blank band. The
    rows add up to the image.
    """
    full = max(1, math.floor(CONTENT_PT * width / A4_PT[0]))
    rows = []
    for leaf in pdf:
        drawn = content_image(leaf)
        x0, y0, x1, y1 = drawn["bbox"]
        rows.append(round((y1 - y0) * width / A4_PT[0]))
    assert sum(rows) == total, (rows, total)
    assert all(page <= full for page in rows), (rows, full)
    assert all(page >= full - math.floor(full * 0.2) for page in rows[:-1]), (rows, full)
    return rows


def content_image(leaf) -> dict:
    """The page image, which starts at the top margin. The header image sits above it."""
    images = leaf.get_image_info(xrefs=True)
    content = [item for item in images if abs(item["bbox"][1] - MARGIN_PT) < PT_TOLERANCE]
    assert len(content) == 1, [item["bbox"] for item in images]
    return content[0]


def drawn_a4_image(pdf, leaf, aspect: float) -> dict:
    """The page image, checked to span the A4 paper width between the margins.

    The image starts 10mm below the top edge and ends at least 10mm above the bottom edge.
    The header occupies the top margin, so only the bottom margin is required to stay blank.

    jsPDF lists every image in a resource dictionary that all pages share, so the image is
    taken from what the page draws rather than from its resources.
    """
    assert abs(leaf.rect.width - A4_PT[0]) < PT_TOLERANCE, leaf.rect
    assert abs(leaf.rect.height - A4_PT[1]) < PT_TOLERANCE, leaf.rect
    drawn = content_image(leaf)
    header = [
        item
        for item in leaf.get_image_info(xrefs=True)
        if abs(item["bbox"][1]) < PT_TOLERANCE and abs(item["bbox"][3] - MARGIN_PT) < PT_TOLERANCE
    ]
    assert len(header) == 1, header
    assert header[0]["bbox"][3] <= drawn["bbox"][1] + PT_TOLERANCE, (header[0]["bbox"], drawn["bbox"])
    x0, y0, x1, y1 = drawn["bbox"]
    assert abs(x0) < PT_TOLERANCE and abs(y0 - MARGIN_PT) < PT_TOLERANCE, drawn["bbox"]
    assert abs(x1 - A4_PT[0]) < PT_TOLERANCE, drawn["bbox"]
    assert abs(y1 - y0 - A4_PT[0] * aspect) < PT_TOLERANCE, drawn["bbox"]
    assert y1 <= A4_PT[1] - MARGIN_PT + PT_TOLERANCE, drawn["bbox"]
    margin = leaf.get_pixmap(clip=fitz.Rect(0, y1 + 2, *A4_PT), dpi=36, colorspace=fitz.csGRAY)
    assert min(margin.samples) >= 250, ("bottom margin is not blank",)
    return pdf.extract_image(drawn["xref"])


def assert_colors(image, preset, tolerance):
    red, green, blue = image.convert("RGB").split()
    chroma = max(
        ImageChops.difference(red, channel).getextrema()[1] for channel in (green, blue)
    )
    assert (chroma > 25 if preset == "balanced" else chroma <= tolerance), (preset, chroma)
