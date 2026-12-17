"""Offline synthetic ranking benchmark. Run from the repository root.

python tests/ranking_benchmark.py [baseline-commit]
Excludes audio inference, network and rendering. No listening data is used.
"""

import shutil
import statistics
import subprocess
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

BENCH = """
window.benchmark = () => {
  let n = 45;
  const rand = () => ((n = Math.imul(n,1664525) + 1013904223 >>> 0) / 4294967296) - .5;
  const vec = () => unit(Array.from({length:512}, rand));
  songs.clear();
  libVersion++;
  for (let i = 0; i < 1000; i++) {
    songs.set(i, {id:i, emb:vec(), artist:"artist "+i, title:"song "+i, discovered:true});
  }
  const targets = Array.from({length:60},vec), target = average(targets);
  const desc = {
    vecs: ALL_TRAITS.map(vec),
    weights: ALL_TRAITS.slice(0,20).map((_,i) => ({i,z:1})),
    textEmb: vec()
  };
  const elapsed = [];
  for (let i = 0; i < 8; i++) {
    libVersion++; // invalidate population statistics, keep the same embeddings
    const start = performance.now();
    const score = makeScorer(target, new Set(), desc, targets);
    let check = 0;
    for (const s of songs.values()) check += score(s).score;
    if (!Number.isFinite(check)) throw Error("Non-finite score");
    elapsed.push(performance.now() - start);
  }
  return elapsed;
};
"""


def measure(browser, app):
    page = browser.new_page(service_workers="block")

    def route(r):
        if not r.request.url.startswith("http://localhost:3000/"):
            return r.abort()
        name = r.request.url.split("?")[0].split("/")[-1] or "index.html"
        if name == "app.js":
            return r.fulfill(content_type="application/javascript", body=app + BENCH)
        if Path(name).is_file():
            return r.fulfill(path=name)
        return r.abort()

    page.route("**/*", route)
    page.goto("http://localhost:3000/")
    page.wait_for_function("!!window.benchmark")
    timings = page.evaluate("benchmark()")
    page.close()
    print(f"First {timings[0]:.1f} ms, median of next seven {statistics.median(timings[1:]):.1f} ms")


with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=shutil.which("chromium"))
    if len(sys.argv) > 1:
        baseline = subprocess.check_output(["git", "show", "--end-of-options", sys.argv[1] + ":app.js"])
        print("Baseline", sys.argv[1])
        measure(browser, baseline.decode())
    print("Working tree")
    measure(browser, Path("app.js").read_text())
    browser.close()
