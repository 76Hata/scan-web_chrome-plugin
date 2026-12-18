import argparse
import json
import re
import shutil
import tempfile
from pathlib import Path

from scroll_export_assertions import assert_export_presets
import fitz
from PIL import Image
from playwright.sync_api import BrowserContext, Page, expect, sync_playwright

ROOT = Path(__file__).resolve().parents[2]
DPR = 1.0
URL = "http://scanweb-fixture.test/region"
HTML = """
<!doctype html><style>
body{margin:0;background:#fafafa}
#plain{position:relative;margin:10px;width:180px;height:60px;background:#68beee}
.panel{position:relative;margin-left:30px;width:370px;height:250px;overflow:auto;scrollbar-width:none}
canvas{display:block;width:94%;height:1000px}
canvas:hover{filter:brightness(0.5)}
#inner{position:relative;margin-left:35px;width:250px;height:150px;overflow:auto;scrollbar-width:none}
#inner canvas{height:500px}
.clipped{left:-100px}
</style><div id="plain">Regular element</div>
<div id="outer" class="panel"></div>
<script>
const outer = document.querySelector('#outer');
function pattern(target, height, offset = 0) {
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  for (let row = 0; row < height; row++) {
    const at = row + offset;
    ctx.fillStyle = 'rgb(' + ((at*at*17+at*43)%251) + ',51,163)';
    ctx.fillRect(0,row,1,1);
  }
  target.append(canvas);
}
const mode = new URLSearchParams(location.search).get('case');
if (mode === 'nested') {
  const inner = document.createElement('div');
  inner.id = 'inner';
  outer.append(inner);
  pattern(inner, 500);
}
if (mode === 'sparse' || mode === 'unconfirmed') {
  outer.style.overflowAnchor = 'none';
  const spacer = document.createElement('div');
  spacer.style.height = '100px';
  outer.append(spacer);
  pattern(outer, 1000);
  if (mode === 'sparse') {
    const anchor = document.createElement('strong');
    anchor.textContent = 'Visible A1';
    anchor.style.cssText = 'position:relative;left:4px;font:12px sans-serif;background:white';
    outer.append(anchor);
    window.anchorTop = () => anchor.getBoundingClientRect().top;
    const content = document.createElement('div');
    content.style.cssText = 'position:relative;height:0;top:99px';
    outer.insertBefore(content, spacer.nextSibling);
    content.append(anchor);
  }
  outer.addEventListener('scroll', () => {
    if (outer.scrollTop > 600) spacer.style.height = '139px';
  });
} else if (mode === 'wobble') {
  // A 26px block between frames 2 and 4 disappears while the panel is at 880-1760px and comes
  // back above the view at 1760px, so the page contracts and then grows back (once).
  outer.style.overflowAnchor = 'none';
  outer.style.height = '550px';
  const parts = [[1500, 0], [26, 1500], [1474, 1526]];
  const canvases = parts.map(([rows, offset]) => {
    pattern(outer, rows, offset);
    const canvas = outer.lastElementChild;
    canvas.style.height = rows + 'px';
    return canvas;
  });
  window.wobble = { shrunk: false, grown: false };
  outer.addEventListener('scroll', () => {
    const state = window.wobble;
    if (!state.shrunk && outer.scrollTop >= 880 && outer.scrollTop < 1760) {
      canvases[1].style.display = 'none';
      state.shrunk = true;
    } else if (state.shrunk && !state.grown && outer.scrollTop >= 1760) {
      canvases[1].style.display = 'block';
      state.grown = true;
    }
  });
} else if (mode === 'corrected' || mode === 'corrected-complete') {
  outer.style.overflowAnchor = 'none';
  outer.style.height = '550px';
  pattern(outer, 1800);
  outer.firstElementChild.style.height = '1800px';
  outer.addEventListener('scroll', function moveContent() {
    if (mode === 'corrected-complete') {
      outer.firstElementChild.style.transform =
        outer.scrollTop > 500 && outer.scrollTop < 1000 ? 'translateY(-39px)' : '';
    } else if (outer.scrollTop > 500) {
      outer.firstElementChild.style.marginTop = '-39px';
      outer.removeEventListener('scroll', moveContent);
    }
  });
}
const staged = mode === 'staged' || mode === 'staged-mid';
if (staged) {
  // The panel takes back any upward scroll longer than 300px.
  outer.style.overflowAnchor = 'none';
  pattern(outer, 3000);
  outer.firstElementChild.style.height = '3000px';
}
if (mode === 'multi') {
  outer.style.height = '540px';
  pattern(outer, 9000);
  outer.firstElementChild.style.height = '9000px';
}
if (mode === 'clipped') outer.classList.add('clipped');
if (mode === 'narrow') outer.style.width = '32px';
if (!['multi', 'corrected', 'corrected-complete', 'sparse', 'unconfirmed', 'wobble'].includes(mode) && !staged) pattern(outer,1000);
outer.scrollTop = mode === 'nested' ? 0 : mode === 'staged' ? 2750 : mode === 'staged-mid' ? 2200 : 172;
if (staged) {
  let previous = outer.scrollTop;
  outer.addEventListener('scroll', () => {
    if (previous - outer.scrollTop > 300) outer.scrollTop = previous;
    previous = outer.scrollTop;
  });
}
</script>
"""


def assert_a4_pages(pdf) -> None:
    """Every page, the last included, is A4 portrait (595.28 x 841.89 pt)."""
    for page in pdf:
        assert abs(page.rect.width - 595.28) < 0.01 and abs(page.rect.height - 841.89) < 0.01, (
            page.number,
            page.rect,
        )


def save_diagnostic(page: Page, source: str) -> dict:
    expect(page.locator("#diagnostic-json")).to_have_count(0)
    raw = page.locator("#diagnostic-record").text_content()
    assert raw
    data = json.loads(raw)
    assert data["source"] == source
    assert data["mode"] == ("full" if source == "full" else "region")
    assert all(value not in raw for value in (
        "imageDataUrl", "data:image", "scanweb-fixture", "Regular element",
        "scanweb-test", "downloadsSubdir", '"title"', '"url"', "storageKey",
    ))
    print("diagnostics", source, data["status"], flush=True)
    return data


def assert_preview_controls(page: Page, multiple: bool) -> None:
    image = page.locator(".preview-pane img")
    expect(image).to_be_visible()
    controls = page.locator("main.preview .layout aside.controls")
    expect(controls.locator('input[name="format"]')).to_have_count(3)
    expect(controls.locator('input[name="preset"]')).to_have_count(3)
    expect(controls.locator('input[name="destination"]')).to_have_count(2)
    expect(controls.locator("button.primary")).to_be_enabled()
    expect(page.locator(".header")).to_have_count(0)
    expect(page.locator(".preview-heading .lang select")).to_be_visible()
    expect(page.locator(".controls .preview-heading")).to_be_visible()
    expect(page.locator("#png-format")).to_have_count(0)
    expect(page.locator("#diagnostic-json")).to_have_count(0)
    pane = page.locator(".preview-pane").bounding_box()
    heading = page.locator(".preview-heading").bounding_box()
    assert pane and heading, (pane, heading)
    assert pane["y"] < 24, pane
    assert pane["height"] > 240, pane
    assert heading["y"] >= pane["y"] + pane["height"] - 1, (heading, pane)
    if not multiple:
        expect(page.locator("#preview-counter, #preview-prev, #preview-next")).to_have_count(0)
        return
    counter = page.locator("#preview-counter")
    prev = page.locator("#preview-prev")
    following = page.locator("#preview-next")
    expect(counter).to_have_text("1 / 2")
    expect(prev).to_be_disabled()
    expect(image).to_have_js_property("naturalHeight", 8192)
    following.click()
    expect(counter).to_have_text("2 / 2")
    expect(following).to_be_disabled()
    expect(image).to_have_js_property("naturalHeight", 808)
    prev.click()
    expect(counter).to_have_text("1 / 2")
    expect(image).to_have_js_property("naturalHeight", 8192)


def run_case(ctx: BrowserContext, target: Page, origin: str, case: str) -> None:
    target.goto(URL + "?case=" + case)
    before_anchor = target.evaluate("window.anchorTop?.()")
    label = "全体|Full page" if case == "full" else "部分選択|Select area"
    popup = ctx.new_page()
    popup.goto(origin + "/popup.html")
    button = popup.get_by_role("button", name=re.compile(label))
    expect(button).to_be_enabled()
    if case == "popup":
        for locale in ("ja", "en"):
            popup.get_by_role("combobox").select_option(locale)
            expect(popup.get_by_role("button")).to_have_count(3)
            expect(popup.get_by_role("button", name=re.compile("全体|Full page"))).to_be_enabled()
            expect(button).to_be_enabled()
        popup.close()
        print(case, "PASS", flush=True)
        return
    target.bring_to_front()
    if case == "full":
        with ctx.expect_page(timeout=45000) as opened:
            button.evaluate("(el) => el.click()")
        result = opened.value
    else:
        button.evaluate("(el) => el.click()")
        expect(target.locator("#scanweb-region-overlay-root")).to_be_visible()
    normal = case in ("plain", "full", "production")
    if case != "full":
        x, y = {"narrow": (61, 105), "plain": (35, 35), "nested": (307, 105), "clipped": (288, 105)}.get(
            case, (386, 105)
        )
        target.mouse.move(x, y)
        target.keyboard.down("Control")
        highlight = target.locator("#scanweb-region-overlay-root > div")
        if case == "nested":
            expect(highlight).to_have_css("width", "250px")
            target.keyboard.press("Shift")
            expect(highlight).to_have_css("width", "370px")
        expect(highlight).to_have_css(
            "border-top-color", "rgb(37, 99, 235)" if normal else "rgb(162, 28, 175)"
        )
        if not normal:
            expect(target.locator("#scanweb-region-hint")).to_contain_text(
                re.compile("内部スクロール|Capture scrollable")
            )
        with ctx.expect_page(timeout=45000) as opened:
            target.mouse.click(x, y, button="right")
        target.keyboard.up("Control")
        result = opened.value
    if normal:
        expect(result).to_have_url(re.compile(r"/preview\.html\?id="))
        assert_preview_controls(result, False)
        if case in ("full", "plain", "production"):
            original = result.locator("img").evaluate("(img) => [img.naturalWidth, img.naturalHeight]")
            result.locator('input[name="preset"]').nth(1).check()
            save = result.get_by_role("button", name=re.compile("保存する|^Save$"))
            for index, suffix in ((1, ".png"), (2, ".pdf")):
                result.locator('input[name="format"]').nth(index).check()
                with result.expect_download() as saved:
                    save.click()
                assert saved.value.suggested_filename.endswith(suffix)
                path = saved.value.path()
                if suffix == ".png":
                    with Image.open(path) as png:
                        assert png.format == "PNG" and list(png.size) == original
                else:
                    with fitz.open(path) as pdf:
                        assert pdf.is_pdf and pdf.page_count >= 1
                        images = pdf[0].get_image_info()
                        content = [item for item in images if item["bbox"][1] > 1]
                        assert len(content) == 1 and content[0]["width"] == original[0]
                        assert_a4_pages(pdf)
            expect(result.locator("#save")).to_be_enabled()
            diagnostic = save_diagnostic(result, "full" if case == "full" else "rectangle")
            assert diagnostic["status"] == "not_evaluated"
            assert [diagnostic["width"], diagnostic["height"]] == original
            assert diagnostic["export"]["pdf"]["pageCount"] >= 1
            print(case, "preview.html PNG/PDF downloads PASS", flush=True)
    else:
        expect(result).to_have_url(re.compile(r"/preview\.html#"))
        if case == "narrow":
            expect(result.locator("#diagnostic-record")).to_be_attached(timeout=30000)
            expect(result.locator("#diagnostic-json")).to_have_count(0)
            expect(result.locator(".preview-pane img")).to_have_count(0)
            diagnostic = save_diagnostic(result, "scroll")
            assert diagnostic["status"] == "failed" and diagnostic["reasons"]
            print("zero-frame diagnostic", diagnostic["reasons"], flush=True)
            result.close()
            return
        expect(result.locator("#result")).to_be_attached(timeout=90000)
        assert_preview_controls(result, case == "multi")
        report = json.loads(result.locator("#result").text_content())
        assert not (report.get("pageScroll") or {}).get("installed"), report
        expected = (
            "incomplete"
            if case in ("clipped", "corrected", "sparse", "unconfirmed", "staged-mid")
            else "complete"
        )
        assert report["status"] == expected, report
        if case == "clipped":
            assert "selected_region_clipped" in report["reasons"], report
            assert report["band"]["left"] == 0, report
        assert (
            report["coverage"]["reachedTop"] and report["coverage"]["reachedBottom"]
        ), report
        assert report["coverage"]["frames"] > 1, report
        restore = report["restore"]
        if case == "staged-mid":
            # Going back from the end to 2200px is an upward scroll of 550px, which the panel
            # takes back, so the restore cannot be confirmed.
            assert not restore["restored"], restore
            assert "restore_unconfirmed" in report["reasons"], report
            assert target.locator("#outer").evaluate("(el) => el.scrollTop") == 2750
        elif case in ("corrected", "unconfirmed"):
            assert not restore["restored"], restore
            assert restore["failureReason"] == "no_anchor_height_changed", restore
            assert restore["original"]["scrollTop"] == restore["final"]["scrollTop"] == 172
            assert restore["numericDeltaPx"] == 0
        else:
            assert restore["restored"], report
        expected_top = {"nested": 0, "sparse": 211, "staged": 2750}.get(case, 172)
        if case != "staged-mid":
            assert target.locator("#outer").evaluate("(el) => el.scrollTop") == expected_top
        if case == "sparse":
            assert restore["method"] == "content_anchor", restore
            assert restore["numericDeltaPx"] == 39, restore
            assert target.evaluate("window.anchorTop()") == before_anchor
            assert restore["final"]["scrollHeight"] - restore["original"]["scrollHeight"] == 39
        if case == "corrected":
            seam = next(seam for seam in report["seams"]["list"] if seam["kind"] == "corrected")
            assert seam["offsetPx"] - seam["deltaPx"] == 39 and seam["overlapResolved"], seam
            assert seam["overlapCheck"]["pixelExact"], seam
            assert "corrected_coverage_mismatch" in report["reasons"], report
        if case == "corrected-complete":
            corrections = [seam for seam in report["seams"]["list"] if seam["kind"] == "corrected"]
            assert [s["offsetPx"] - s["deltaPx"] for s in corrections] == [39, -39], corrections
            assert all(s["overlapCheck"]["pixelExact"] for s in corrections), corrections
            assert report["coverage"]["outputRows"] == report["coverage"]["expectedRows"] == 1800
        if case == "wobble":
            repairs = report["coverage"]["repairs"]
            assert [(r["kind"], r["outcome"]) for r in repairs] == [("height", "verified")], repairs
            assert report["reasons"] == [] and report["seams"]["corrected"] == 0, report
            assert report["seams"]["ambiguous"] == 0 and report["seams"]["gap"] == 0, report
            assert report["coverage"]["outputRows"] == report["coverage"]["expectedRows"], report
            assert report["coverage"]["outputRows"] == round(3000 * report["scale"]), report
            assert target.evaluate("window.wobble") == {"shrunk": True, "grown": True}
        assert target.locator("html > div[aria-hidden=true]").count() == 0
        if case in ("staged", "staged-mid"):
            strategy = report["top"]["strategy"]
            assert strategy["jumpRebounds"] == 1 and strategy["switchedToClimbAt"] == 0, strategy
            assert [a["mode"] for a in report["top"]["attempts"]][:2] == ["jump", "climb"], report
        if case in ("multi", "export"):
            # Chromium headless can expose a blob UUID as the suggested download name.
            result.evaluate("""() => {
                const api = (globalThis.browser ?? chrome).downloads;
                const download = api.download.bind(api);
                window.requestedNames = [];
                api.download = options => {
                    window.requestedNames.push(options.filename);
                    return download(options);
                };
            }""")
        if case == "multi":
            result.locator('input[name="format"][value="jpeg"]').check()
            result.locator('input[name="preset"][value="balanced"]').check()
            images = []
            result.on("download", lambda item: images.append(item))
            result.locator("#save").click()
            expect(result.locator("#save")).to_be_enabled(timeout=30000)
            assert len(images) == len(set(result.evaluate("window.requestedNames"))) == 2
            for item, height in zip(images, (8192, 808), strict=True):
                with Image.open(item.path()) as image:
                    assert image.format == "JPEG" and image.size == (370, height)
            print("partial selection: multi navigation and JPEG downloads PASS", flush=True)
        if case == "export":
            result.locator('input[name="format"][value="jpeg"]').check()
            result.locator('input[name="preset"][value="balanced"]').check()
            result.locator(".controls > label.filename input").fill("scanweb-test")
            with result.expect_download() as jpeg:
                result.locator("#save").click()
            expect(result.locator("#save")).to_be_enabled()
            assert result.evaluate("window.requestedNames[0]").split("/")[-1] == "scanweb-test.jpg"
            with Image.open(jpeg.value.path()) as image:
                assert image.format == "JPEG" and image.size == (370, 1000)
            print("partial selection: JPEG and filename PASS", flush=True)
            assert_export_presets(result, report, shared_preview=True)
            result.locator('input[name="format"][value="png"]').check()
            result.locator('input[name="preset"][value="balanced"]').check()
            expect(result.locator("#png-format")).to_have_count(0)
            result.locator('input[name="destination"][value="ask"]').check()
            result.evaluate("""() => {
                window.showSaveFilePicker = async () => { throw new DOMException('', 'AbortError'); };
            }""")
            result.locator("#save").click()
            expect(result.locator("#save")).to_be_enabled()
            failed = json.loads(result.locator("#result").text_content())["export"]
            assert failed["reason"] == "output_save_cancelled", failed
            result.locator('input[name="destination"][value="downloads"]').check()
            result.evaluate("""() => {
                const api = (globalThis.browser ?? chrome).downloads;
                const {download, search} = api;
                api.download = async () => 987654;
                api.search = async () => [{state: 'interrupted', error: 'FILE_ACCESS_DENIED'}];
                window.restoreDownloads = () => Object.assign(api, {download, search});
            }""")
            result.locator("#save").click()
            expect(result.locator("#save")).to_be_enabled()
            failed = json.loads(result.locator("#result").text_content())["export"]
            assert failed["reason"] == "output_save_failed", failed
            assert failed["downloadError"] == "FILE_ACCESS_DENIED" and failed["saved"] == 0, failed
            result.evaluate("window.restoreDownloads()")
            with result.expect_download() as retry:
                result.locator("#save").click()
            expect(result.locator("#save")).to_be_enabled()
            with Image.open(retry.value.path()) as png:
                assert png.format == "PNG"
            print("partial selection: save cancellation, download interruption and retry PASS", flush=True)
        if case in ("single", "export"):
            diagnostic = save_diagnostic(result, "scroll")
            assert diagnostic["coverage"] == report["coverage"]
            assert diagnostic["restore"] == report["restore"]
        if case == "clipped":
            downloads = []
            result.on("download", lambda item: downloads.append(item))
            for kind in ("pdf", "png"):
                result.locator(f'input[name="format"][value="{kind}"]').check()
                if kind == "pdf":
                    result.once("dialog", lambda dialog: dialog.dismiss())
                result.locator("#save").click()
                expect(result.locator("#save")).to_be_enabled()
                failed = json.loads(result.locator("#result").text_content())["export"]
                if kind == "pdf":
                    assert failed["status"] == "unavailable" and failed["reason"] == "capture_incomplete"
                    assert not failed["splitFallback"] and not downloads
                else:
                    assert failed["fileFormat"] == "png" and failed["format"] == "split", failed
                    assert downloads and all(
                        item.suggested_filename.endswith(".png") for item in downloads
                    )
            result.locator('input[name="format"][value="pdf"]').check()
            result.once("dialog", lambda dialog: dialog.accept())
            with result.expect_download() as saved:
                result.locator("#save").click()
            expect(result.locator("#save")).to_be_enabled()
            exported = json.loads(result.locator("#result").text_content())["export"]
            assert exported["splitFallback"] and exported["fileFormat"] == "pdf"
            with Image.open(saved.value.path()) as image:
                assert image.format == "PNG"
            diagnostic = save_diagnostic(result, "scroll")
            assert diagnostic["status"] == "incomplete"
            assert "selected_region_clipped" in diagnostic["reasons"]
            assert diagnostic["export"]["reason"] == "capture_incomplete"
            print("partial region: declined PDF/merged; accepted PDF fallback", flush=True)
        if case == "wobble":
            result.locator('input[name="format"][value="pdf"]').check()
            result.locator('input[name="preset"][value="balanced"]').check()
            with result.expect_download() as pdf_saved:
                result.locator("#save").click()
            expect(result.locator("#save")).to_be_enabled()
            exported = json.loads(result.locator("#result").text_content())["export"]
            assert exported["fileFormat"] == "pdf" and not exported.get("splitFallback"), exported
            with fitz.open(pdf_saved.value.path()) as pdf:
                assert pdf.is_pdf and pdf.page_count >= 1
                assert_a4_pages(pdf)
                print("wobble: PDF saved, A4 pages", pdf.page_count, flush=True)
        if case in ("single", "corrected", "corrected-complete", "staged", "wobble"):
            result.locator('input[name="format"][value="png"]').check()
            result.locator('input[name="preset"][value="balanced"]').check()
            expect(result.locator("#png-format")).to_have_count(0)
            with result.expect_download() as saved:
                result.locator("#save").click()
            with Image.open(saved.value.path()) as png:
                image = png.convert("RGB")
                height = {"corrected": 1800, "corrected-complete": 1800, "staged": 3000, "wobble": 3000}.get(case, 1000)
                scale = report["scale"]
                if scale == 1:
                    assert image.size == (370, height), image.size
                    assert [
                        image.getpixel((image.width // 2, row))[0]
                        for row in range(image.height)
                    ] == [(row * row * 17 + row * 43) % 251 for row in range(height)]
                else:
                    assert image.size == (round(370 * scale), round(height * scale)), image.size
    print(case, "PASS", flush=True)
    result.close()
    if not popup.is_closed():
        popup.close()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--build", default=".output/chrome-mv3-diagnostics")
    parser.add_argument("--dpr", type=float, default=1.0)
    parser.add_argument("cases", nargs="+")
    args = parser.parse_args()
    global DPR
    DPR = args.dpr
    with sync_playwright() as playwright, tempfile.TemporaryDirectory() as temp:
        ext = Path(temp) / "ext"
        shutil.copytree(ROOT / args.build, ext)
        manifest = ext / "manifest.json"
        data = json.loads(manifest.read_text())
        data["host_permissions"].append("<all_urls>")
        manifest.write_text(json.dumps(data))
        ctx = playwright.chromium.launch_persistent_context(
            str(Path(temp) / "profile"),
            channel="chromium",
            headless=True,
            viewport={"width": 900, "height": 640},
            device_scale_factor=args.dpr,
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
            URL + "**",
            lambda route: route.fulfill(
                status=200, content_type="text/html", body=HTML
            ),
        )
        for case in args.cases:
            run_case(ctx, ctx.pages[0], origin, case)
        ctx.close()


if __name__ == "__main__":
    main()
