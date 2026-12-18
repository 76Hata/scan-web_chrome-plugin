"""PDF page draws: the header image in the top margin, and the capture image below it."""

A4_HEIGHT = 841.89
MARGIN_PT = 10 * 72 / 25.4


def split_draws(draws, tolerance: float):
    """Return (header draw, content draw) from content-stream image placements.

    jsPDF writes the image box with the PDF origin at the bottom. The header fills the top
    margin. The capture image starts at that margin.
    """
    header = []
    content = []
    for draw in draws:
        *matrix, name = draw
        _a, _b, _c, height, _e, bottom = (float(value) for value in matrix)
        top = A4_HEIGHT - (bottom + height)
        if abs(top) <= tolerance and abs(height - MARGIN_PT) <= tolerance:
            header.append((matrix, name))
        elif abs(top - MARGIN_PT) <= tolerance:
            content.append((matrix, name))
    assert len(header) == 1 and len(content) == 1, (len(header), len(content), len(draws))
    return header[0], content[0]


def assert_pdf_headers(path, title: str) -> None:
    """Each page header shows the capture title and page／total, above the page image."""
    import subprocess
    import tempfile

    import fitz

    document = fitz.open(path)
    try:
        total = document.page_count
        assert total >= 1
        for index, page in enumerate(document, start=1):
            header = page.get_pixmap(
                clip=fitz.Rect(0, 0, page.rect.width, MARGIN_PT), dpi=144, colorspace=fitz.csRGB
            )
            with tempfile.NamedTemporaryFile(suffix=".png") as image:
                header.save(image.name)
                title_text = subprocess.check_output(
                    ["tesseract", image.name, "stdout", "-l", "eng", "--psm", "6"],
                    text=True,
                    stderr=subprocess.DEVNULL,
                )
            compact = "".join(title_text.split())
            assert title.replace(" ", "") in compact, (index, title_text)
            right = page.get_pixmap(
                clip=fitz.Rect(page.rect.width * 0.62, 0, page.rect.width, MARGIN_PT),
                dpi=216,
                colorspace=fitz.csGRAY,
            )
            with tempfile.NamedTemporaryFile(suffix=".png") as image:
                right.save(image.name)
                number_text = subprocess.check_output(
                    [
                        "tesseract",
                        image.name,
                        "stdout",
                        "-l",
                        "eng",
                        "--psm",
                        "7",
                        "-c",
                        "tessedit_char_whitelist=0123456789/",
                    ],
                    text=True,
                    stderr=subprocess.DEVNULL,
                )
            digits = "".join(ch for ch in number_text if ch.isdigit() or ch == "/")
            assert digits == f"{index}/{total}", (index, total, number_text, digits)
            # The header band ends where the capture image starts.
            images = page.get_image_info()
            content = [item for item in images if abs(item["bbox"][1] - MARGIN_PT) < 0.05]
            band = [item for item in images if abs(item["bbox"][1]) < 0.05]
            assert len(content) == 1 and len(band) == 1, images
            assert band[0]["bbox"][3] <= content[0]["bbox"][1] + 0.05, (band, content)
    finally:
        document.close()
