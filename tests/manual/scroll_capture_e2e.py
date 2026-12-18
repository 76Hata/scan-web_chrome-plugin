import json
import shutil
import tempfile
import sys
from hashlib import sha256
from pathlib import Path
from scroll_export_assertions import assert_export_presets
from PIL import Image
from playwright.sync_api import sync_playwright, expect

built = Path(__file__).resolve().parents[2] / ".output/chrome-mv3-diagnostics"
html = """<!doctype html><style>
body{margin:0}main{height:100vh;overflow:auto;overflow-anchor:none}section{height:160px;display:flex}
canvas{display:block;width:100%;height:160px}#surface{position:relative}
#float{position:fixed;left:30px;top:220px;width:74px;height:38px;background:magenta;z-index:2}
</style><main><div id="surface"></div></main><div id="float"></div><script>
const kind=location.pathname.split('/').pop(), sc=document.querySelector('main'), root=document.querySelector('#surface');
const max=kind==='long'?56:kind==='virtual'?16:['rebound','rebound-recovery','replaced'].includes(kind)?121:12;
const row=i=>{const el=document.createElement('section');el.dataset.turn='';el.dataset.turnId='PRIVATE_'+i;
const cv=document.createElement('canvas');cv.width=1;cv.height=160;el.append(cv);const ctx=cv.getContext('2d');
for(let r=0;r<160;r++){const n=i*160+r;ctx.fillStyle='rgb('+((n*n*17+n*43)%251)+',50,160)';ctx.fillRect(0,r,1,1)}
return el;};
function render(){
  let i=Math.max(0,Math.floor(sc.scrollTop/160)-2);
  root.replaceChildren();
  for(;i<Math.min(max,Math.floor((sc.scrollTop+sc.clientHeight)/160)+3);i++){
    const el=row(i);el.style.cssText='position:absolute;width:100%;top:'+i*160+'px';root.append(el);
  }
}
if(kind==='virtual'){ root.style.height=max*160+'px'; sc.addEventListener('scroll',render);render(); }
else {for(let i=kind==='delay'?3:0;i<max;i++)root.append(row(i));}

if(['rebound','rebound-recovery','replaced'].includes(kind))root.style.height='19873px';
sc.scrollTop=['rebound','rebound-recovery','replaced'].includes(kind)?19232:kind==='staged'?850:240;
// Exercise the fallback path when a page cached the native setter before the guard was installed.
const setNativeTop = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop').set;
if(kind==='rebound'){
  root.style.height='26000px';
  let changes=0;
  const timer=setInterval(()=>{
    root.style.height=(26000-225*++changes)+'px';
    if(changes===27){root.style.height='19873px';clearInterval(timer);}
  },130);
  sc.addEventListener('scroll',()=>{if(sc.scrollTop<19232)setNativeTop.call(sc,Math.min(19232,sc.scrollHeight-sc.clientHeight))});
}
if(kind==='rebound-recovery'){
  let lastWrite=0, resizing=false, ready=false;
  sc.addEventListener('scroll',()=>{
    if(ready||sc.scrollTop>=19232)return;
    lastWrite=performance.now();
    setNativeTop.call(sc,19232);
    if(resizing)return;
    resizing=true;
    let tick=0;
    const timer=setInterval(()=>{
      root.style.height=(19873+(++tick%2)*30)+'px';
      if(performance.now()-lastWrite>=350){ready=true;root.style.height='19873px';clearInterval(timer);}
    },40);
  });
}
if(kind==='replaced'){
  sc.addEventListener('scroll',()=>{
    if(sc.scrollTop===0)sc.replaceWith(sc.cloneNode(true));
  });
}
if(kind==='staged'){
  let previous=850;
  sc.addEventListener('scroll',()=>{
    if(previous-sc.scrollTop>550) setNativeTop.call(sc,previous);
    previous=sc.scrollTop;
  });
}
if(kind==='unstable'){
  sc.addEventListener('scroll',()=>{if(sc.scrollTop===0&&!window.loaded){
    window.loaded=true;
    setInterval(()=>{root.firstChild.dataset.turnId='PRIVATE_0';root.firstChild.firstChild.title='PRIVATE_'+performance.now();root.firstChild.firstChild.setAttribute('srcset','PRIVATE_'+performance.now())},80)
  }});
}
if(kind==='height-only'){
  root.style.paddingBottom='70px';
  sc.addEventListener('scroll',()=>{if(sc.scrollTop>450&&!window.loaded){window.loaded=true;root.style.paddingBottom='0px'}});
}

if(kind==='delay')sc.addEventListener('scroll',()=>{if(sc.scrollTop===0&&!window.loaded){window.loaded=true;setTimeout(()=>root.prepend(row(0),row(1),row(2)),450)}});
if(kind==='layout')sc.addEventListener('scroll',()=>{if(sc.scrollTop>450&&!window.loaded){window.loaded=true;root.firstChild.style.height='230px'}});
</script>"""
with sync_playwright() as p, tempfile.TemporaryDirectory() as tmp:
    ext = Path(tmp) / "ext"
    shutil.copytree(built, ext)
    manifest = ext / "manifest.json"
    data = json.loads(manifest.read_text())
    data["host_permissions"].append("<all_urls>")
    manifest.write_text(json.dumps(data))
    ctx = p.chromium.launch_persistent_context(
        str(Path(tmp) / "profile"),
        channel="chromium",
        headless=True,
        viewport={"width": 900, "height": 641},
        accept_downloads=True,
        args=[
            "--no-sandbox",
            f"--disable-extensions-except={ext}",
            f"--load-extension={ext}",
            "--enable-precise-memory-info",
        ],
    )
    worker = (
        ctx.service_workers[0]
        if ctx.service_workers
        else ctx.wait_for_event("serviceworker")
    )
    origin = worker.url.rsplit("/", 1)[0]
    ctx.route(
        "https://chatgpt.com/**",
        lambda route: route.fulfill(status=200, content_type="text/html", body=html),
    )
    target = ctx.pages[0]
    target.goto("https://chatgpt.com/c/long")
    tabid = worker.evaluate(
        "async()=> (await chrome.tabs.query({active:true,currentWindow:true}))[0].id"
    )
    gui = ctx.new_page()
    cases = (
        "long",
        "layout",
        "delay",
        "virtual",
        "abort",
        "rebound",
        "rebound-recovery",
        "replaced",
        "staged",
        "unstable",
        "height-only",
    )
    for name in sys.argv[1:] or cases:
        target.goto("https://chatgpt.com/c/" + name)
        digest = sha256(target.url.encode()).hexdigest()
        gui.goto(f"{origin}/scroll-capture.html#{tabid}:{digest}")
        gui.reload()
        gui.locator("#start").click()
        if name == "abort":
            target.wait_for_function('document.querySelector("main").scrollTop === 0')
            target.keyboard.press("Escape")
        expect(gui.locator("#json")).to_be_enabled(timeout=70000)
        report = json.loads(gui.locator("#result").inner_text())
        print(
            name,
            report.get("status"),
            report.get("reasons"),
            report.get("coverage"),
            report.get("restore"),
            report.get("floating"),
            report.get("memory"),
            flush=True,
        )
        assert "PRIVATE_" not in json.dumps(report)
        assert target.locator("#float").evaluate("(el)=>el.style.visibility") == ""
        if name == "replaced":
            assert report["stopReason"] == "top_scroller_replaced", report
            assert report["top"]["scrollerStatus"] == "replaced", report
            assert report["coverage"]["frames"] == 0, report
            assert not report["restore"]["restored"], report
            continue
        assert report["restore"]["restored"], report
        if name == "rebound-recovery":
            assert report["status"] == "complete", report.get("stopReason")
            assert report["top"]["attempts"][0]["observation"]["heightChanges"] > 1, report
        if name in ("rebound", "unstable"):
            assert report["status"] == "failed", report
            assert report["coverage"]["frames"] == 0 and not report["tiles"], report
            assert (
                report["coverage"]["contentFrom"] is None
                and report["coverage"]["contentTo"] is None
            )
            expect(gui.locator("#save")).to_be_disabled()
            if name == "rebound":
                assert report["stopReason"] == "top_scroll_rebounded", report
                assert report["top"]["reachedTopOnce"], report
                assert not report["top"]["reachedTop"] and not report["top"]["settled"], report
                assert report["top"]["finalScrollTop"] == 19232, report
                assert report["top"]["heightChanges"] >= 1, report
                samples = report["top"]["attempts"][0]["observation"]["samples"]
                assert samples[0]["scrollTop"] == 0 and samples[0]["scrollerConnected"], report
                assert any(sample["scrollTop"] == 19232 for sample in samples), report
                assert any(
                    sample["immediate"]["scrollTop"] < sample["after"]["scrollTop"]
                    and sample["result"] == "rebounded"
                    for sample in report["top"]["attempts"]
                ), report
            else:
                assert report["stopReason"] == "top_visible_content_unstable", report
                assert report["top"]["reachedTop"] and not report["top"]["settled"], (
                    report
                )
        elif name == "staged":
            assert report["status"] == "complete", report
            assert [sample["result"] for sample in report["top"]["attempts"]][:3] == [
                "rebounded",
                "advanced",
                "reached",
            ], report
        elif name == "height-only":
            assert (
                report["status"] == "complete"
                and report["changes"]["heightChangedDuringWalk"]
            ), report
        elif name == "layout":
            assert report["status"] == "incomplete", report
        elif name == "abort":
            assert "aborted_by_user" in report["reasons"], report
            assert target.locator("main").evaluate("(el)=>el.scrollTop") == 240
        elif name == "long":
            assert report["status"] == "complete", report
            assert len(report["tiles"]) == 2, report
            images = []
            gui.on("download", lambda item: images.append(item))
            gui.locator("#save").click()
            expect(gui.locator("#save")).to_be_enabled(timeout=30000)
            assert len(images) == 2, images
            actual = []
            for item in images:
                image = Image.open(item.path()).convert("RGB")
                actual.extend(
                    image.getpixel((image.width // 2, y))[0]
                    for y in range(image.height)
                )
            assert actual == [(n * n * 17 + n * 43) % 251 for n in range(8960)], (
                len(actual),
                actual[:20],
            )
            split_pixels = [Image.open(item.path()).convert("RGBA") for item in images]
            expected_height = sum(image.height for image in split_pixels)
            expected_pixels = b"".join(image.tobytes() for image in split_pixels)
            expect(gui.locator("#preview-pane img")).to_have_count(1)
            expect(gui.locator("#preview-counter")).to_have_text("1 / 2")
            gui.locator("#preview-next").click()
            expect(gui.locator("#preview-pane img")).to_have_attribute("alt", "撮影画像 2")
            expect(gui.locator("#preview-counter")).to_have_text("2 / 2")
            gui.locator("#preview-prev").click()
            expect(gui.locator("#preview-pane img")).to_have_attribute("alt", "撮影画像 1")
            gui.locator('input[name="file-format"][value="png"]').check()
            for mode, split_count in (("merged", 0), ("both", 2)):
                images.clear()
                gui.locator("#png-format").select_option(mode)
                gui.locator("#save").click()
                expect(gui.locator("#save")).to_be_enabled(timeout=30000)
                assert len(images) == split_count + 1, images
                exported = json.loads(gui.locator("#result").inner_text())["export"]
                assert exported["fileFormat"] == "png", exported
                assert exported["format"] == mode and exported["status"] == "saved", exported
                assert exported["merged"] == {"status": "saved", "reason": None}, exported
                if split_count:
                    for exported, expected in zip(images[:split_count], split_pixels, strict=True):
                        with Image.open(exported.path()) as split:
                            assert split.convert("RGBA").tobytes() == expected.tobytes()
                with Image.open(images[-1].path()) as merged:
                    assert merged.size == (split_pixels[0].width, expected_height)
                    assert merged.convert("RGBA").tobytes() == expected_pixels
                print(f"{mode}: {split_count} split PNGs, one pixel-identical merged PNG", flush=True)
            images.clear()
            gui.locator('input[name="file-format"][value="pdf"]').check()
            gui.locator('input[name="quality"][value="balanced"]').check()
            gui.locator("#save").click()
            expect(gui.locator("#save")).to_be_enabled(timeout=60000)
            assert len(images) == 1 and images[0].suggested_filename.endswith(".pdf"), images
            from pypdf import PdfReader

            reader = PdfReader(images[0].path())
            exported = json.loads(gui.locator("#result").inner_text())["export"]
            assert exported["fileFormat"] == "pdf" and exported["status"] == "saved", exported
            assert exported["pdf"] == {
                "status": "saved",
                "reason": None,
                "pages": len(reader.pages),
            }, exported
            assert len(reader.pages) >= 1
            print(
                f"pdf: {len(reader.pages)} pages from OPFS tiles without dropping split PNGs",
                flush=True,
            )
            with gui.expect_download() as result:
                gui.locator("#json").click()
            current_report = json.loads(gui.locator("#result").inner_text())
            assert current_report["export"]["status"] == "saved", current_report
            assert current_report["status"] == report["status"]
            assert json.loads(result.value.path().read_text()) == current_report
            images.clear()
            gui.locator('input[name="file-format"][value="png"]').check()
            gui.evaluate("""() => {
              const proto = OffscreenCanvasRenderingContext2D.prototype;
              const original = proto.getImageData;
              proto.getImageData = function () {
                proto.getImageData = original;
                throw new DOMException('simulated pixel read error', 'EncodingError');
              };
            }""")
            gui.locator("#png-format").select_option("merged")
            gui.once("dialog", lambda dialog: dialog.accept())
            gui.locator("#save").click()
            expect(gui.locator("#save")).to_be_enabled(timeout=30000)
            assert len(images) == 2
            assert b"".join(
                Image.open(item.path()).convert("RGBA").tobytes() for item in images
            ) == expected_pixels
            exported = json.loads(gui.locator("#result").inner_text())["export"]
            assert exported["status"] == "partial" and exported["saved"] == 2, exported
            assert exported["merged"] == {
                "status": "unavailable", "reason": "canvas_encode_failed"
            }, exported
            expect(gui.locator("#save-status")).to_contain_text("画素の読み出しに失敗")
            print("encoder failure: both split PNGs recovered with the original pixels", flush=True)
            assert_export_presets(gui, report)
        else:
            assert report["coverage"]["reachedBottom"], report
            if name == "delay":
                assert (
                    report["top"]["heightChanges"] >= 1
                    and target.locator("main").evaluate("(el)=>el.scrollTop") == 720
                ), report
    ctx.close()
