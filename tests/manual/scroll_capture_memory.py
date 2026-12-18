"""Compare long capture and PNG save in isolated Chromium profiles.

Run the same command with --build pointing to each build. Use --compare to
verify that differing tile boundaries still produce identical decoded pixels.
Requires Playwright's Chromium, psutil and Pillow.
"""

import argparse
import json
import re
import shutil
import tempfile
import threading
import time
from hashlib import sha256
from pathlib import Path

import psutil
from PIL import Image
from playwright.sync_api import expect, sync_playwright

HTML = """<!doctype html><style>body{margin:0}main{height:100vh;overflow:auto}section{display:block}
canvas{display:block;width:100%;image-rendering:pixelated}</style><main></main><script>
const sc=document.querySelector('main');const N=__N__;let seed=7;const rnd=()=>(seed=(seed*1103515245+12345)&0x7fffffff)/0x7fffffff;
for(let i=0;i<N;i++){const h=180+((i*7919)%241);const el=document.createElement('section');el.dataset.turn='';el.dataset.turnId='t'+i;
const cv=document.createElement('canvas');cv.width=300;cv.height=h;cv.style.height=h+'px';const ctx=cv.getContext('2d');const img=ctx.createImageData(300,h);
for(let p=0;p<img.data.length;p+=4){const ink=rnd()<0.18;const v=ink?30+((i*13)%60):250;img.data[p]=v;img.data[p+1]=v;img.data[p+2]=ink?v+40:250;img.data[p+3]=255;}
ctx.putImageData(img,0,0);el.append(cv);sc.append(el);}
sc.scrollTop=sc.scrollHeight;</script>"""


def locate_browser(profile: Path) -> psutil.Process:
    flag = f"--user-data-dir={profile}"
    for proc in psutil.process_iter(["cmdline"]):
        args = proc.info["cmdline"] or []
        if flag in args and not any(arg.startswith("--type=") for arg in args):
            return proc
    raise RuntimeError("Chromium browser process for this profile was not found")


def rss_by_kind(browser: psutil.Process) -> dict[str, float]:
    mib = 1024**2
    by = {
        kind: 0.0
        for kind in (
            "browser",
            "gpu",
            "utility",
            "renderer:page",
            "renderer:ext",
            "other",
        )
    }
    for proc in [browser, *browser.children(recursive=True)]:
        try:
            args = proc.cmdline()
            kind = next(
                (
                    arg.removeprefix("--type=")
                    for arg in args
                    if arg.startswith("--type=")
                ),
                "",
            )
            if proc.pid == browser.pid:
                bucket = "browser"
            elif kind == "renderer":
                bucket = (
                    "renderer:ext" if "--extension-process" in args else "renderer:page"
                )
            else:
                bucket = {"gpu-process": "gpu", "utility": "utility"}.get(kind, "other")
            by[bucket] += proc.memory_info().rss / mib
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue
    by["tree"] = sum(by.values())
    return {key: round(value, 2) for key, value in by.items()}


class Sampler:
    def __init__(self, browser: psutil.Process) -> None:
        self.browser = browser
        self.samples = []
        self.phase = "idle"
        self.start = time.monotonic()
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self._sample, daemon=True)

    def _sample(self) -> None:
        while not self.stop.is_set():
            when = round(time.monotonic() - self.start, 3)
            self.samples.append(
                {"t": when, "phase": self.phase, **rss_by_kind(self.browser)}
            )
            self.stop.wait(0.1 if self.phase == "save" else 0.25)

    def close(self) -> None:
        self.stop.set()
        self.thread.join()


def check_pngs(downloads, tiles: list, expected_rows: int) -> str:
    assert len(downloads) == len(tiles), (len(downloads), len(tiles))
    digest = sha256()
    rows = 0
    for file, tile in zip(downloads, tiles, strict=True):
        with Image.open(file.path()) as png:
            assert png.format == "PNG", png.format
            assert png.size == (tile["width"], tile["height"]), (png.size, tile)
            png.verify()
        with Image.open(file.path()) as png:
            image = png.convert("RGB")
            digest.update(image.tobytes())
            rows += image.height
    assert rows == expected_rows, (rows, expected_rows)
    return digest.hexdigest()


def run(build: Path, turns: int) -> dict:
    html = HTML.replace("__N__", str(turns))
    with sync_playwright() as playwright, tempfile.TemporaryDirectory() as temp:
        extension = Path(temp) / "ext"
        profile = Path(temp) / "profile"
        shutil.copytree(build, extension)
        manifest = extension / "manifest.json"
        data = json.loads(manifest.read_text())
        data["host_permissions"].append("<all_urls>")
        manifest.write_text(json.dumps(data))
        ctx = playwright.chromium.launch_persistent_context(
            str(profile),
            channel="chromium",
            headless=True,
            viewport={"width": 900, "height": 641},
            accept_downloads=True,
            args=[
                "--no-sandbox",
                f"--disable-extensions-except={extension}",
                f"--load-extension={extension}",
                "--enable-precise-memory-info",
            ],
        )
        browser = locate_browser(profile)
        worker = (
            ctx.service_workers[0]
            if ctx.service_workers
            else ctx.wait_for_event("serviceworker")
        )
        origin = worker.url.rsplit("/", 1)[0]
        ctx.route(
            "https://chatgpt.com/**",
            lambda route: route.fulfill(
                status=200,
                content_type="text/html",
                body=html,
            ),
        )
        target = ctx.pages[0]
        target.goto("https://chatgpt.com/c/long-noise")
        total = target.evaluate("document.querySelector('main').scrollHeight")
        tabid = worker.evaluate(
            "async () => (await chrome.tabs.query({active: true, currentWindow: true}))[0].id"
        )
        result = ctx.new_page()
        result.goto(
            f"{origin}/scroll-capture.html#{tabid}:{sha256(target.url.encode()).hexdigest()}"
        )
        result.reload()
        started = result.locator("#start")
        expect(started).to_be_enabled()
        sampler = Sampler(browser)
        sampler.thread.start()
        counters = []
        try:
            before = rss_by_kind(browser)
            sampler.phase = "capture"
            started.click()
            ready = result.locator("#json")
            while ready.is_disabled():
                elapsed = time.monotonic() - sampler.start
                if elapsed > 900:
                    raise RuntimeError("capture timeout")
                status = result.locator("#status").inner_text()
                frame = re.search(r"(\d+) 枚撮影", status)
                if frame:
                    counters.append(
                        {
                            "t": round(elapsed, 3),
                            "frames": int(frame.group(1)),
                            **rss_by_kind(browser),
                        }
                    )
                result.wait_for_timeout(1000)
            report = json.loads(result.locator("#result").inner_text())
            assert report["status"] == "complete", report
            after_capture = rss_by_kind(browser)
            print(
                f"Capture complete: {report['coverage']['frames']} frames; saving",
                flush=True,
            )
            downloads = []
            result.on("download", lambda item: downloads.append(item))
            sampler.phase = "save"
            result.locator("#save").click()
            expect(result.locator("#save")).to_be_enabled(timeout=120000)
            assert len(downloads) == len(report["tiles"]), (
                len(downloads),
                report["tiles"],
            )
            for item in downloads:
                assert item.failure() is None
            after_save = rss_by_kind(browser)
            sampler.phase = "validate"
            image_sha256 = check_pngs(downloads, report["tiles"], total)
            sampler.phase = "close"
            result.close()
            target.wait_for_timeout(6000)
            after_close = rss_by_kind(browser)
        finally:
            sampler.close()
            ctx.close()
    peaks = {}
    for phase in ("capture", "save"):
        samples = [sample for sample in sampler.samples if sample["phase"] == phase]
        peaks[phase] = {
            "samples": len(samples),
            **(
                {key: max(sample[key] for sample in samples) for key in before}
                if samples
                else {}
            ),
        }
    return {
        "build": str(build),
        "turns": turns,
        "documentPx": total,
        "frames": report["coverage"]["frames"],
        "elapsedSec": report["elapsedSec"],
        "tiles": report["tiles"],
        "imageSha256": image_sha256,
        "reportMemory": report["memory"],
        "rssMiB": {
            "before": before,
            "peak": peaks,
            "afterCapture": after_capture,
            "afterSave": after_save,
            "afterResultClose6s": after_close,
        },
        "frameSamples": counters,
        "processSamples": sampler.samples,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--compare", type=Path)
    parser.add_argument("--turns", default=400, type=int)
    args = parser.parse_args()
    summary = run(args.build.resolve(), args.turns)
    args.output.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n")
    if args.compare:
        baseline = json.loads(args.compare.read_text())
        for key in ("turns", "documentPx", "frames", "imageSha256"):
            assert summary[key] == baseline[key], (key, baseline[key], summary[key])
    print(
        json.dumps(
            {k: v for k, v in summary.items() if not k.endswith("Samples")},
            ensure_ascii=False,
        )
    )


if __name__ == "__main__":
    main()
