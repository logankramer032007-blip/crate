"""Run python tests/graph_browser.py. Checks the graph inside the real page, with every outside service blocked."""

import shutil
from pathlib import Path

from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
HOOK = """
window.check = async (withGraph) => {
  songs.clear(); libVersion++;
  const job = {cancelled:false}, calls = {mb:0, heard:[]};
  // Artists differ slightly in sound and share a little of the seed's genre; the graph links only the Kin.
  const track = (artist, x) => ({id:artist, title:"Song", artist, emb:unit([1, x, 0]), discovered:true});
  const seed = {...track("Seed", 0), discovered:false};
  songs.set("Seed", seed);
  for (let i = 0; i < 20; i++) songs.set("Other " + i, track("Other " + i, 0.5 + i / 1000));
  songs.set("Kin 0", track("Kin 0", 0.51)); libVersion++;
  mbArtist = async (name) => { calls.mb++; return {tags:[["soul", 0.1]], begin:2000, found:true}; };
  findArtistSongs = async (name) => [track(name, 0.51)];
  listenToAll = async (list) => { for (const s of list) { calls.heard.push(s.artist); songs.set(s.id, s); } libVersion++; };
  lookupFans = async (names) => { for (const n of names) fans[primaryArtist(n)] = n === "Kin 2" ? 9e6 : 100; };
  CrateGraph.reset(withGraph ? "kg/" : "none/");
  const desc = {vecs:ALL_TRAITS.map(() => unit([0, 0, 1])), weights:[], tags:[["soul", 1]], year:2000};
  desc.graph = await discoverByGraph(["Seed"], job, withGraph === "small" ? {max:1000} : ANY);
  const got = await pickArtists(seed.emb, new Set(["Seed"]), new Set(["seed"]), ANY, desc, new Set(), 10, null, job);
  return {...calls, order:got.groups.map(g => g.name), linked:desc.graph.size, why:CrateGraph.reason(desc.graph.get("kin 0"))};
};
window.genres = async () => { await CrateGraph.ready(); return [genreSim([["neo soul", 1]], [["contemporary r&b", 1]]), genreSim([["neo soul", 1]], [["black metal", 1]])]; };
window.ready = true;
"""
INDEX = {"v": 1, "genres": {"neo soul": {"contemporary r b": 0.5}}}
KIN = {"seed": {"id": "m", "b": 2000, "s": ["Soul"], "r": [[f"Kin {i}", 0.9 - i / 100, 0.8, 2001, "person", "Dana Producer"] for i in range(9)]
                + [["Weak", 0.2, 0.1, 1960, "", ""]]}}

with sync_playwright() as pw:
    b = pw.chromium.launch(executable_path=shutil.which("chromium"))
    page = b.new_page(service_workers="block")
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))

    def route(r):
        u = r.request.url
        if not u.startswith("http://localhost:3000/"):
            return r.abort()
        name = u.split("?")[0].removeprefix("http://localhost:3000/") or "index.html"
        if name == "app.js":
            return r.fulfill(content_type="application/javascript", body=(root / name).read_text() + HOOK)
        if name == "kg/index.json":
            return r.fulfill(json=INDEX)
        if name.startswith("kg/"):
            return r.fulfill(json=KIN)
        path = root / name
        return r.fulfill(path=path) if path.is_file() else r.fulfill(status=404)

    page.route("**/*", route)
    page.goto("http://localhost:3000/")
    page.wait_for_function("!!window.ready")

    off, on, small = (page.evaluate("mode => check(mode)", m) for m in (False, True, "small"))
    assert off["linked"] == 0 and off["heard"] == [] and len(off["order"]) == 10
    assert len(on["heard"]) == 6 and "Weak" not in on["heard"]
    assert all(n.startswith("Kin") for n in on["order"][:5]), on["order"]
    assert on["mb"] < off["mb"]
    assert on["why"] == "Dana Producer links them to Seed."
    assert "Kin 2" not in small["heard"]  # the size limit still applies
    near, far = page.evaluate("genres()")
    assert abs(near - 0.3) < 1e-6 and far == 0
    assert not errors, errors
    b.close()
print("Graph browser tests passed")
