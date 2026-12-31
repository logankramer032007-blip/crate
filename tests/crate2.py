"""Crate 2 trial checks, offline with made-up fingerprints. Run python tests/crate2.py.

The usual app must be untouched without ?crate2, and the sound-only list must ignore listener and producer signals.
"""

import mimetypes
import shutil
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

root = Path(__file__).resolve().parents[1]
origin = "http://localhost:3000/"
HOOKS = """
window.trial = {
  async fill() {
    songs.clear(); libVersion++;
    const at = d => Float32Array.from([Math.cos(d*Math.PI/180), Math.sin(d*Math.PI/180)]);
    const add = (id, d, artist, more = {}) => saveSong({id, title:"Song " + id, artist, source:"deezer", emb:at(d), discovered:true, ...more});
    await add("seed", 0, "Seed Artist", {discovered:false});
    await add("seed2", 1, "Seed Artist");
    await add("near", 4, "Near");
    await add("mid", 12, "Mid");
    await add("popular", 30, "Popular");
    await add("blocked", 2, "Blocked");
    await add("far", 85, "Far");
    await add("known", 3, "Known", {discovered:false});
    taste.banned = ["blocked"];
    const g = (id, score, more = {}) => ({key:primaryArtist(songs.get(id).artist), name:songs.get(id).artist, isNew:true, score, songs:[{s:songs.get(id), score}], ...more});
    const listeners = {seed:"Seed Artist", strength:1};
    const state = {groups:[g("popular", 1, {listeners, producer:"Someone"}), g("mid", .5)], target:at(0), targets:null, seedIds:["seed"],
      seedKeys:new Set(["seed artist"]), exclude:new Set(["seed"]), skip:new Set(), lvl:ANY, blend:null, isText:false, recent:{artists:new Set(), tracks:new Set()}};
    lastSearch = {state, target:state.target, mode:"lib", seedLabel:"Seed"};
    renderResults(state);
  },
  text() { lastSearch.state = {...lastSearch.state, isText:true}; renderResults(lastSearch.state); },
  history: () => localStorage["crate.recentLists"] + localStorage["crate.shown"],
};
"""

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=shutil.which("chromium"))
    errors, loaded = [], []

    def open_page(query):
        page = browser.new_page(viewport={"width": 320, "height": 800})
        page.set_default_timeout(8000)
        page.on("pageerror", lambda e: errors.append(str(e)))

        def route(r):
            name = r.request.url.split("?")[0].removeprefix(origin) or "index.html"
            if not r.request.url.startswith(origin) or not (root / name).is_file():
                return r.abort()
            loaded.append(name)
            body = (root / name).read_bytes() + (HOOKS.encode() if name == "app.js" else b"")
            kind = "text/javascript" if name.endswith(".mjs") else mimetypes.guess_type(name)[0]
            r.fulfill(body=body, content_type=kind)

        page.route("**/*", route)
        page.goto(origin + query)
        page.wait_for_function("!!window.trial")
        page.evaluate("trial.fill()")
        expect(page.locator("#resultList .drow")).to_have_count(2)
        return page

    page = open_page("")
    assert not page.locator("#soundOnly").count()
    assert not any(name.startswith("v2/") for name in loaded), "The trial must not load by default"
    page.close()

    page = open_page("?crate2")
    assert not any(name.startswith("v2/") for name in loaded), "Nothing loads until it is asked for"
    before = page.evaluate("trial.history()")
    usual = page.locator("#resultList .dtitle").all_text_contents()
    page.click("#soundOnly > button")
    rows = page.locator("#soundOnlyList .t")
    # Closest first, whether or not the artist is known. Seed artist, blocked artist and the weak match are left out.
    expect(rows).to_have_text(["Song known", "Song near", "Song mid", "Song popular"])
    why = page.locator("#soundOnlyList .why").all_text_contents()
    assert why == ["Not in your usual list.", "Not in your usual list.", "Number 2 in your usual list.", "Number 1 in your usual list."], why
    # Crate redraws its own list in the background. That must not take the focus out of this one.
    page.locator("#soundOnlyList button").first.focus()
    page.evaluate("renderResults(lastSearch.state)")
    page.wait_for_timeout(400)
    assert page.evaluate("!!document.activeElement.closest('#soundOnlyList')")
    assert "2 by artists" in page.inner_text("#soundOnly [role=status]")
    assert page.locator("#resultList .dtitle").all_text_contents() == usual, "The usual list must not move"
    assert page.evaluate("trial.history()") == before, "Comparing must not count as showing songs"
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.evaluate("trial.text()")
    expect(rows).to_have_count(0)
    assert "Start from a song" in page.inner_text("#soundOnly [role=status]")
    page.click("#soundOnly > button")
    assert page.get_attribute("#soundOnly > button", "aria-expanded") == "false"
    page.close()
    assert not errors, errors
    print("Off by default, sound-only order, blocks, unchanged list and history, 320px layout passed")
    browser.close()
