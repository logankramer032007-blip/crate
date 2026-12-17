"""Offline phone regressions. Run with python tests/phone.py [webkit]."""
import shutil
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
origin = "http://localhost:3000/"
hooks = """
window.mobileTest = async () => {
  const vecs = await getTraitVecs();
  const seed = {id:"seed",title:"Seed",artist:"Artist",source:"file",emb:vecs[0]};
  await saveSong(seed);
  const breakdown = await describeSong(seed.id);
  fillBreakdown(document.createElement('div'),breakdown);
  let peak=0, active=0;
  prepareAudio=async()=>{ peak=Math.max(peak,++active); await sleep(20);return []; };
  embedChunks=async()=>{ await sleep(5); active--;return vecs[1]; };
  await Promise.all([1,2,3].map(i=>listenToAll([1,2,3].map(j=>({...seed,id:i+"-"+j})),{})));
  return [phoneMode,vecs.length,vecs.every(v=>Math.abs(dot(v,v)-1)<0.001),peak,active];
};
window.fakeCatalog=()=>{
  searchSongs=async()=>[{title:"Track",artist:"Example"}];
  deezerArtist=async()=>({exact:{id:1}});
  deezerRelated=async()=>[{name:"Second"},{name:"Third"}];
  findArtistSongs=async name=>[{artist:name,id:name,title:"Test",previewUrl:"test.mp3"}];
};
"""
with sync_playwright() as pw:
    webkit = "webkit" in sys.argv
    browser = pw.webkit.launch() if webkit else pw.chromium.launch(executable_path=shutil.which("chromium"))
    page = browser.new_page(**pw.devices["iPhone 13"])
    page.set_default_timeout(10000)
    errors, workers = [], []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("worker", lambda w: workers.append(w.url))

    def route(r):
        if not r.request.url.startswith(origin):
            return r.abort()
        name = r.request.url.split("?")[0].split("/")[-1] or "index.html"
        if name == "app.js":
            return r.fulfill(content_type="application/javascript", body=(root/name).read_text()+hooks)
        if (root/name).is_file():
            return r.fulfill(path=str(root/name))
        r.abort()

    page.route("**/*",route)
    page.goto(origin)
    page.wait_for_selector("#tasteDNA:not(.hidden)",state="attached")
    assert page.evaluate("mobileTest()") == [True,136,True,1,0]
    assert page.evaluate("localStorage.getItem('crate.audioInFlight')") is None
    page.reload()
    page.wait_for_function("document.querySelector('#libStat').textContent.startsWith('10 songs')")
    page.evaluate("localStorage.setItem('crate.audioInFlight',String(Date.now()))")
    page.reload()
    assert "interrupted" in page.inner_text("#mobileInfo")
    page.evaluate("fakeCatalog()")
    page.fill("#libSearch","Example")
    page.click("#find")
    page.wait_for_selector("#lightResults li:nth-child(2)")
    assert page.locator("#lightResults button.play").count() == 2
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.click("#mobileInfo a")
    page.wait_for_selector("#buildBlend")
    assert not errors and not workers, (errors,workers)
    print("Phone trait vectors, serialized decoding, library restore, light mode and recovery passed")
    browser.close()
