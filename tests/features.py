"""Offline checks for the live app's features that tests/browser.py and tests/phone.py do not cover.

Run python tests/features.py, or name sections to run only those: python tests/features.py lean dig
The app's own files run unchanged, workers included. Only the network and the two AI models are replaced: catalogs
answer from the made-up table below, previews are plain tones, and the stand-in listening model turns a tone's pitch
into a direction (10 Hz is one degree). Nothing here says anything about how good real matches are.

Section "bugs" repeats faults that were found in the app and fixed. Any that come back are listed and fail the run.
"""

import functools
import http.server
import io
import json
import math
import mimetypes
import re
import shutil
import struct
import sys
import tempfile
import threading
import time
import wave
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

from playwright.sync_api import expect, sync_playwright

root = Path(__file__).resolve().parents[1]
origin = "http://localhost:3000/"
# No outside address resolves, so a missed route cannot reach a live service.
OFFLINE = ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost"]

# ---------- made-up music ----------
# name: (Deezer id, fans, on Apple too, [(title, degrees)])
ARTISTS = {
    "Seed Artist": (1, 40000, False, [(f"Seed {n}", 10 + n) for n in range(1, 13)]),
    "Second Seed": (2, 30000, False, [("Second One", 60), ("Second Two", 62)]),
    "Nearby": (3, 9000, False, [("Nearby One", 12), ("Nearby Two", 16)]),
    "Midway": (4, 700, False, [("Midway One", 36), ("Midway Two", 40)]),
    "Faraway": (5, 2000, False, [("Faraway One", 84), ("Faraway Two", 88)]),
    "Huge Name": (6, 8000000, False, [(f"Huge {n}", 14 + n) for n in range(1, 13)]),
    "Credit Friend": (7, 5000, False, [("Credit One", 22)]),
    "Fan Favourite": (8, 6000, False, [("Fan One", 26)]),
    "List Find": (9, 4000, False, [("List One", 30)]),
    "Apple Only": (None, None, True, [("Apple One", 20), ("Apple Two", 24), ("Apple Three", 28)]),
}
RELATED = {1: ["Nearby", "Midway", "Faraway", "Huge Name"], 2: ["Midway", "Faraway"]}
TRACKS = {}  # Deezer track id: (artist, title, degrees)
for artist, (aid, _, _, tracks) in ARTISTS.items():
    if aid:
        for n, (title, deg) in enumerate(tracks):
            TRACKS[aid * 100 + n] = (artist, title, deg)


def tone(deg, seconds=1.0, rate=8000):
    """A quiet sine whose pitch carries the direction: 10 Hz per degree, from 200 Hz."""
    out = io.BytesIO()
    hz = 200 + deg * 10
    with wave.open(out, "wb") as w:
        w.setparams((1, 2, rate, 0, "NONE", "NONE"))
        w.writeframes(b"".join(struct.pack("<h", int(9000 * math.sin(2 * math.pi * hz * i / rate))) for i in range(int(rate * seconds))))
    return out.getvalue()


tone = functools.lru_cache(None)(tone)


def dz(tid, preview=True):
    artist, title, deg = TRACKS[tid]
    return {"id": tid, "title": title, "artist": {"name": artist}, "album": {"title": title + " LP", "cover_medium": ""},
            "preview": f"https://media.example/{deg}/dz{tid}.wav" if preview else ""}


def dz_of(artist):
    return [dz(t) for t, row in TRACKS.items() if row[0] == artist]


def apple_of(artist):
    return [{"kind": "song", "trackId": 9000 + i, "trackName": t, "artistName": artist, "collectionName": "", "artworkUrl100": "",
             "previewUrl": f"https://media.example/{deg}/am{9000 + i}.wav", "trackViewUrl": "https://music.apple.com/x",
             "primaryGenreName": "Alternative", "releaseDate": "1996-01-01T00:00:00Z"} for i, (t, deg) in enumerate(ARTISTS[artist][3])]


# Stand-in for Transformers.js. worker.js and llm-worker.js import it from the pinned address, as they do live.
FAKE_AI = """
const writer = %s;
const at = deg => { const v = new Float32Array(512); v[0] = Math.cos(deg*Math.PI/180); v[1] = Math.sin(deg*Math.PI/180); return v; };
export const env = {backends:{onnx:{wasm:{}}}};
const processor = async chunk => ({input_features:{data:chunk}});
processor.feature_extractor = {config:{}};
export const AutoProcessor = {from_pretrained: async () => processor};
export const ClapAudioModelWithProjection = {from_pretrained: async () => async ({input_features}) => {
  const d = input_features.data; let up = 0, first = -1, last = 0;
  for (let i = 1; i < d.length; i++) if (d[i-1] < 0 && d[i] >= 0) { if (first < 0) first = i; else up++; last = i; }
  return {audio_embeds:{data:at((up * 48000 / (last - first) - 200) / 10)}};
}};
export const AutoTokenizer = {from_pretrained: async () => texts => ({texts})};
// "angle 30" and a few trait phrases point somewhere on the audio plane. Every other phrase is unrelated to all audio.
const known = [["dreamy",12],["shoegaze",12],["angry",88],["metal",88]];
const word = t => {
  const m = t.match(/angle (\\d+)/); if (m) return at(+m[1]);
  const k = known.find(([w]) => t.includes(w)); if (k) return at(k[1]);
  const v = new Float32Array(512); let h = 7; for (const c of t) h = (h * 31 + c.charCodeAt(0)) %% 500; v[2 + h] = 1; return v;
};
export const ClapTextModelWithProjection = {from_pretrained: async () => async ({texts}) => {
  const data = new Float32Array(512 * texts.length); texts.forEach((t, i) => data.set(word(t), i * 512));
  return {text_embeds:{data, dims:[texts.length, 512]}};
}};
export const pipeline = async () => {
  if (writer === "broken") throw new Error("no memory");
  return async () => {
    if (writer === "hang") await new Promise(() => {});
    return [{generated_text:[{content:writer === "empty" ? "ok" : "<think>notes</think>\\nHazy guitars and slow drums tie these songs together."}]}];
  };
};
"""

# Records what the app hands the phone's lock screen, and keeps its button handlers so tests can press them.
INIT = """
window.lockScreen = {};
const set = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession);
navigator.mediaSession.setActionHandler = (name, fn) => { lockScreen[name] = fn; set(name, fn); };
"""


class App:
    """One fresh browser profile with the fake network behind it."""

    def __init__(self, browser, **flags):
        self.down = set(flags.get("down", ()))  # catalogs that fail
        self.held, self.hold = [], None  # catalog that answers only when released
        self.writer = flags.get("writer", "good")
        self.gone = set()  # previews whose connection drops
        self.extra = {}  # (host, path) -> answer, for one test only
        self.seen, self.errors = [], []
        self.context = browser.new_context(viewport={"width": 900, "height": 900}, accept_downloads=True)
        self.context.add_init_script(INIT)
        self.page = self.context.new_page()
        self.page.set_default_timeout(12000)
        self.page.on("pageerror", lambda e: self.errors.append(str(e)))
        self.page.route("**/*", self.route)
        self.open()

    def open(self, query=""):
        self.page.goto(origin + query)
        self.page.wait_for_function("typeof P !== 'undefined' && dbh !== null && document.querySelector('#libStat').textContent !== ''")
        # Genre lookups are limited to one a second. Answer them from the app's own saved copy.
        self.page.evaluate("""names => { for (const n of names) mbCache[primaryArtist(n)] = {tags:[], begin:null, cur:true, id:n === "Seed Artist" ? "mb-seed" : null, found:true}; }""", list(ARTISTS))

    def close(self):
        assert not self.errors, self.errors
        self.context.close()

    # ---------- network ----------
    def route(self, r):
        u = urlparse(r.request.url)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        host, path = u.netloc, unquote(u.path)
        if host == "localhost:3000":
            file = root / (path.lstrip("/") or "index.html")
            if not file.is_file():
                return r.abort()
            kind = "text/javascript" if file.suffix in (".js", ".mjs") else mimetypes.guess_type(file.name)[0]
            return r.fulfill(body=file.read_bytes(), content_type=kind)
        self.seen.append((host, path, q, r.request.headers))
        if host == "cdn.jsdelivr.net":
            return r.fulfill(body=FAKE_AI % json.dumps(self.writer), content_type="text/javascript",
                             headers={"access-control-allow-origin": "*", "cache-control": "no-store"})
        if host in self.down or path in self.gone:
            return r.abort()
        if self.hold == host:
            return self.held.append(r)
        self.answer(r, host, path, q)

    def release(self):
        held, self.held, self.hold = self.held, [], None
        for r in held:
            u = urlparse(r.request.url)
            self.answer(r, u.netloc, unquote(u.path), {k: v[0] for k, v in parse_qs(u.query).items()})

    def answer(self, r, host, path, q):
        cors = {"access-control-allow-origin": "*"}
        if host == "media.example" or path.endswith("/stream"):
            deg = 33 if path.endswith("/stream") else int(path.split("/")[1])
            return r.fulfill(status=206 if path.endswith("/stream") else 200, body=tone(deg), content_type="audio/wav", headers=cors)
        data = self.extra.get((host, path))
        if data is None:
            data = self.catalog(host, path, q)
        if callable(data):
            data = data(q)
        if data is None:
            return r.fulfill(status=404, body="{}", content_type="application/json", headers=cors)
        body = json.dumps(data)
        if "callback" in q:
            return r.fulfill(body=f"{q['callback']}({body})", content_type="text/javascript")
        r.fulfill(body=body, content_type="application/json", headers=cors)

    def catalog(self, host, path, q):
        if host == "itunes.apple.com":
            words = set(q["term"].lower().split())
            names = [n for n, row in ARTISTS.items() if row[2]]
            if q.get("attribute") == "artistTerm":
                return {"results": [x for n in names if n.lower() == q["term"].lower() for x in apple_of(n)]}
            return {"results": [x for n in names for x in apple_of(n) if words <= set(f"{x['trackName']} {n}".lower().split())]}
        if host == "api.deezer.com":
            part = path.strip("/").split("/")
            text = q.get("q", "")
            exact = re.match(r'artist:"(.+)" track:"(.+)"', text)
            words = set((" ".join(exact.groups()) if exact else text).lower().split())
            if path in ("/search", "/search/track"):
                return {"data": [dz(t) for t, (a, title, _) in TRACKS.items() if words and words <= set(f"{title} {a}".lower().split())]}
            if path == "/search/artist":
                return {"data": [{"id": aid, "name": n, "nb_fan": f} for n, (aid, f, _, _) in ARTISTS.items() if aid and n.lower() == text.lower()]}
            if path == "/search/playlist":
                return {"data": [{"id": 77}]}
            if part[0] == "artist" and part[2] == "related":
                return {"data": [{"id": ARTISTS[n][0], "name": n, "nb_fan": ARTISTS[n][1]} for n in RELATED.get(int(part[1]), [])]}
            if part[0] == "artist" and part[2] == "top":
                return {"data": next(dz_of(n) for n, row in ARTISTS.items() if row[0] == int(part[1]))[: int(q["limit"])]}
            if part[0] == "playlist" and part[-1] == "tracks":
                return {"data": dz_of("List Find") if part[1] == "77" else [dz(100), dz(300), dz(400), dz(800, preview=False)]}
            if part[0] == "playlist":
                return {"error": {"code": 800}} if part[1] == "404" else {"title": "Night Mix"}
            if part[0] == "track":
                return {**dz(int(part[1])), "bpm": 100}
        if host == "api.audius.co":
            row = {"title": "Open Song", "user": {"name": "Open Artist"}, "is_streamable": True, "permalink": "/open/song"}
            return {"data": [{**row, "id": "abc"}, {**row, "id": "gated", "title": "Open Gated", "is_stream_gated": True},
                             {**row, "id": "bad/id", "title": "Open Bad"}] if "open" in q["query"].lower() else []}
        if host == "www.wikidata.org":
            return {"search": [{"id": "Q1"}] if q["search"] == "Seed 1" else []}
        if host == "query.wikidata.org":
            pat = {"prod": {"value": "http://www.wikidata.org/entity/Q9"}}
            if "?perfLabel" in q["query"]:
                return {"results": {"bindings": [{**pat, "perfLabel": {"value": "Seed Artist"}, "prodLabel": {"value": "Pat Maker"}}]}}
            return {"results": {"bindings": [{**pat, "artistLabel": {"value": "Credit Friend"}}]}}
        if host == "labs.api.listenbrainz.org":
            return [{"name": "Fan Favourite", "score": 50}]
        if host == "musicbrainz.org":
            return {"artists": []}
        return None

    # ---------- common steps ----------
    def add(self, *ids, discovered=False):
        """Put songs in the library as if Crate had already heard them."""
        rows = [{**dz(t), "deg": TRACKS[t][2]} for t in ids]
        self.page.evaluate("""async ([rows, discovered]) => {
          for (const t of rows) {
            const emb = new Float32Array(512); emb[0] = Math.cos(t.deg*Math.PI/180); emb[1] = Math.sin(t.deg*Math.PI/180);
            await saveSong({...fromDeezer(t), emb, discovered, twoClips:true, genre:"", year:"", bpm:null});
          }
          updateStat();
        }""", [rows, discovered])

    def done(self):
        self.page.wait_for_function("!finding && !pickJobs.length", timeout=30000)

    def pick(self, title):
        self.page.fill("#libSearch", title)
        self.page.locator("#suggest [role=option]").first.click()

    def titles(self):
        return self.page.locator("#resultList .dtitle").all_text_contents()

    def artists(self):
        return self.page.locator("#resultList .dartist strong").all_text_contents()

    def forget(self):
        """Artists from the last five lists are held back. Clear that, so a small made-up library can be searched again."""
        self.page.evaluate("() => { recentLists = []; }")

    def search(self, *ids):
        self.page.evaluate("ids => searchFrom(ids)", [f"dz:{i}" for i in ids])
        self.done()


def section_catalogs(browser):
    app = App(browser)
    p = app.page
    rows = p.locator("#suggest [role=option]")
    # All three catalogs answer, and the same song in two of them appears once.
    app.extra[("api.deezer.com", "/search")] = {"data": [{**dz(100), "title": "Apple One", "artist": {"name": "Apple Only"}}, dz(100)]}
    p.fill("#libSearch", "apple one")
    expect(rows).to_have_count(2)
    assert "Apple One" in rows.first.inner_text() and "Deezer" in rows.first.inner_text()
    app.extra.clear()
    p.fill("#libSearch", "audius: open")
    expect(rows).to_have_count(1)  # locked and malformed entries are left out
    assert "Audius" in rows.first.inner_text()
    assert not any(h == "itunes.apple.com" and "open" in q.get("term", "") for h, _, q, _ in app.seen), "audius: must ask Audius alone"
    # A dead catalog must not take the others with it.
    app.down = {"itunes.apple.com", "api.audius.co"}
    p.fill("#libSearch", "seed 3")
    expect(rows).to_have_count(1)
    assert "Seed 3" in rows.first.inner_text()
    app.down = {"itunes.apple.com", "api.audius.co", "api.deezer.com"}
    p.fill("#libSearch", "seed 4")
    expect(p.locator("#suggest")).to_contain_text("No songs found")
    # A slow one must not hide what the rest found.
    app.down, app.hold = set(), "itunes.apple.com"
    p.fill("#libSearch", "seed 5")
    expect(rows).to_have_count(1)
    expect(p.locator("#suggest .shint")).to_contain_text("Searching")
    app.release()
    expect(p.locator("#suggest .shint")).to_have_count(0)
    # Audius streams are whole songs: only the first part is asked for, and the song is saved with its own link.
    assert p.evaluate("""async () => { const [c] = await searchSongs("audius: open"); const s = await listenTo(c); return [s.id, Math.round(Math.atan2(s.emb[1], s.emb[0])*180/Math.PI), searchLinks(s).audius]; }""") == [
        "au:abc", 33, "https://audius.co/open/song"]
    assert next(h for host, path, _, h in app.seen if path.endswith("/stream"))["range"] == "bytes=0-1199999"
    # An expired Deezer link is renewed once.
    app.gone = {"/12/old.wav"}
    assert p.evaluate("""async () => { const s = {...fromDeezer({id:300,title:"Nearby One",artist:{name:"Nearby"},preview:"https://media.example/12/old.wav"})}; return !!(await listenTo(s)) && s.previewUrl; }""") == "https://media.example/12/dz300.wav"
    app.close()
    return "three catalogs, duplicates, outages, slow answers, Audius limits and expired previews"


def section_search(browser):
    app = App(browser)
    p = app.page
    app.pick("seed 1")
    p.wait_for_selector("#resultList .drow")
    app.done()
    names = app.artists()
    # Found through related artists, a shared producer, shared listeners and a matching playlist, all through the workers.
    assert set(names) == {"Nearby", "Huge Name", "Credit Friend", "Fan Favourite", "List Find", "Midway", "Faraway"}, names
    assert names[-1] == "Faraway", names
    why = {n: w for n, w in zip(names, p.locator("#resultList .dtxt > .why:first-of-type").all_text_contents())}
    assert "Shares a producer with your song: Pat Maker." in why["Credit Friend"], why
    assert "People who play Seed Artist also play them." in why["Fan Favourite"], why
    assert "dreamy and hazy" in why["Nearby"], why
    assert "Pat Maker" in p.inner_text("#findStatus")
    assert "100 BPM" in p.inner_text("#breakdowns")
    heard = p.evaluate("[...songs.values()].map(s => [s.title, Math.round(Math.atan2(s.emb[1], s.emb[0])*180/Math.PI)])")
    want = {title: deg for _, title, deg in TRACKS.values()}
    assert all(abs(want[t] - deg) <= 1 for t, deg in heard), heard
    app.close()
    return "a whole search through the real workers, with producer, listener and trait notes"


def section_lean(browser):
    app = App(browser)
    p = app.page
    app.add(100, 200)
    app.add(300, 401, 500, discovered=True)
    p.check("#buildBlend")
    app.pick("seed 1")
    p.wait_for_function("picked.length === 1 && !pickJobs.length")
    assert not p.locator(".lean").count(), "One song has nothing to lean against"
    app.pick("second one")
    p.wait_for_function("picked.length === 2 && !pickJobs.length")
    angle = "() => { const t = seedVectors().target; return Math.round(Math.atan2(t[1], t[0])*180/Math.PI); }"
    even = p.evaluate(angle)
    p.click('[aria-label="Lean toward Second One"]')
    assert p.get_attribute('[aria-label="Lean toward Second One"]', "aria-pressed") == "true"
    leaned = p.evaluate(angle)
    assert 34 <= even <= 37 and 42 <= leaned <= 46, (even, leaned)  # 11 and 60 degrees, then 60 counted twice
    p.click("[data-blend=mid]")
    p.click("#find")
    app.done()
    assert p.evaluate("Math.round(Math.atan2(lastSearch.target[1], lastSearch.target[0])*180/Math.PI)") == leaned
    assert app.artists()[0] == "Midway", app.artists()
    assert p.evaluate("JSON.parse(localStorage['crate.vibes'])[0].w") == ["dz:200"]
    assert "In between: 2 songs." in p.inner_text("#findStatus")
    p.click('[aria-label="Lean toward Second One"]')
    assert p.evaluate(angle) == even
    app.close()
    return "leaning moves the blend, reaches the search, is saved and can be undone"


def section_dig(browser):
    app = App(browser)
    p = app.page
    app.add(100)
    app.add(300, 400, 500, discovered=True)
    app.search(100)
    row = p.locator("#resultList .drow", has_text="Midway")
    title = row.locator(".dtitle").inner_text()
    app.forget()
    row.locator(".dig").first.click()
    app.done()
    assert p.evaluate("songs.get(picked[0]).title") == title
    assert p.locator("#digTrail .crumb").all_text_contents() == ["Seed 1 — Seed Artist", f"{title} — Midway"]
    app.forget()
    p.locator("#resultList .dig").first.click()
    app.done()
    assert p.locator("#digTrail button.crumb").count() == 2
    app.forget()
    p.locator("#digTrail button.crumb").first.click()
    app.done()
    assert p.evaluate("picked") == ["dz:100"] and not p.locator("#digTrail").is_visible()
    # Every starting point is kept as a vibe, across reloads, with its lean and chosen qualities.
    p.evaluate("pickWeight.set('dz:300', 2); saveVibe(['dz:100', 'dz:300'], [2])")
    app.open()
    expect(p.locator("#recentVibes .vibe").first).to_have_text("Seed 1 + Nearby One (2)")
    app.forget()
    p.locator("#recentVibes .vibe").first.click()
    app.done()
    assert p.evaluate("[picked, pickWeight.get('dz:300'), lastSearch.state.desc.focus]") == [["dz:100", "dz:300"], 2, [2]]
    p.locator("#resultList .dig").first.click()
    app.done()
    p.click("#digTrail .cleartrail")
    assert not p.locator("#digTrail").is_visible()
    app.close()
    return "dig from here, stepping back, clearing the trail and saved vibes after a reload"


def section_describe(browser):
    app = App(browser)
    p = app.page
    p.click("[data-tab=text]")
    p.fill("#desc", "angle 85")
    p.click("#find")
    expect(p.locator("#findStatus")).to_contain_text("Add some artists in Library")
    app.add(300, 400, 500, discovered=True)
    p.fill("#desc", "")
    p.click("#find")
    expect(p.locator("#findStatus")).to_contain_text("Describe the sound")
    p.fill("#desc", "angle 85")
    p.click("#find")
    p.wait_for_selector("#resultList .drow")
    app.done()
    assert app.artists() == ["Faraway", "Midway", "Nearby"], app.artists()
    assert "angle 85" in p.inner_text("#seedLine")
    p.fill("#desc", "angle 12")
    p.click("#find")
    p.wait_for_function("lastSearch.seedLabel.includes('angle 12')")
    app.done()
    assert p.evaluate("Math.round(Math.atan2(lastSearch.target[1], lastSearch.target[0])*180/Math.PI)") == 12
    app.close()
    return "description search order, empty description and empty library"


def section_explain(browser):
    app = App(browser)
    p = app.page
    app.add(100)
    app.add(300, 400, 500, discovered=True)
    app.search(100)
    status, summary = p.locator("#explainStatus"), p.locator("#explainSummary")
    p.click("#explain")
    expect(summary).to_have_text("Hazy guitars and slow drums tie these songs together.")
    expect(status).to_contain_text("Summary written by Qwen3-0.6B")
    near = p.locator("#resultList .drow", has_text="Nearby")
    assert "Sound in common: " in near.inner_text() and "dreamy and hazy" in near.inner_text()
    # Each failure keeps the plain notes, and says what happened.
    for writer, message in [("empty", "didn't come through cleanly"), ("broken", "Couldn't run the writing model")]:
        app.writer = writer
        p.evaluate("resetLLM()")
        p.click("#explain")
        expect(status).to_contain_text(message)
        expect(summary).to_contain_text("What stands out in your pick")
        expect(p.locator("#explain")).to_be_enabled()
    app.writer = "hang"
    p.evaluate("resetLLM()")
    p.click("#explain")
    expect(status).to_contain_text("writing model")
    p.click("#cancelExplain")
    expect(status).to_have_text("Cancelled.")
    assert p.is_enabled("#explain") and not p.locator("#cancelExplain").is_visible()
    app.close()
    return "written summary, garbled answer, failed model and cancelling"


def section_media(browser):
    app = App(browser)
    p = app.page
    app.add(100)
    app.add(300, 400, 500, discovered=True)
    app.search(100)
    playing = "P.playing && !P.el.paused && P.el.currentTime > 0"
    p.click("#playAll")
    p.wait_for_function(playing)
    now = "() => [navigator.mediaSession.metadata.title, navigator.mediaSession.metadata.artist]"
    queue = p.evaluate("P.queue.map(s => [s.title, s.artist])")
    assert p.evaluate(now) == queue[0]
    assert p.evaluate("Object.keys(lockScreen).sort()") == ["nexttrack", "pause", "play", "previoustrack"]
    p.evaluate("lockScreen.nexttrack()")
    p.wait_for_function("P.i === 1 && " + playing)
    assert p.evaluate(now) == queue[1] and p.inner_text("#pTitle") == queue[1][0]
    p.evaluate("lockScreen.pause()")
    p.wait_for_function("P.el.paused && !P.playing")
    p.evaluate("lockScreen.play()")
    p.wait_for_function(playing)
    p.evaluate("lockScreen.previoustrack()")
    p.wait_for_function("P.i === 0 && " + playing)
    assert p.evaluate(now) == queue[0]
    app.close()
    return "lock screen title, play, pause, next and previous"


def section_deep(browser):
    app = App(browser)
    p = app.page
    app.add(100)
    app.add(300, 600, discovered=True)
    app.search(100)
    shown = set(app.titles())
    p.click("#deepBtn")
    p.wait_for_function("!finding && document.querySelector('#deepStatus').textContent.includes('deep cuts:')")
    rows = p.locator("#deepList .plrow")
    text = rows.all_inner_texts()
    # Seed Artist was searched from; Huge Name is over 300,000 fans. The first five of each catalog count as hits.
    assert len(text) == 2 and any("from the artist you searched" in t for t in text), text
    titles = p.locator("#deepList .t").all_text_contents()
    hits = {f"{who} {n}" for who in ("Seed", "Huge") for n in range(1, 6)}
    assert not set(titles) & (hits | shown), titles
    assert p.is_enabled("#deepBtn") and p.evaluate("statusTarget") == "findStatus"
    p.evaluate("() => { document.querySelector('#deepBtn').click(); document.querySelector('#cancelFind').click(); }")
    p.wait_for_function("!finding")
    expect(p.locator("#deepStatus")).to_contain_text("Stopped")
    app.close()
    return "deep cuts skip hits and shown songs, and can be stopped"


def section_batch(browser):
    app = App(browser)
    p = app.page
    p.click("[data-view=library]")
    log = p.locator("#addLog")
    p.click("#addArtists")
    expect(log).to_contain_text("Type at least one artist")
    p.select_option("#perArtist", "5")
    app.extra[("media.example", "x")] = None
    p.fill("#artists", "Apple Only\n\n  Seed Artist \nNobody Known")
    p.click("#addArtists")
    expect(log).to_contain_text("Done. Added 8 songs.")  # three on Apple, five of twelve on Deezer
    assert "Nobody Known: not found on Apple Music or Deezer" in log.inner_text()
    assert "8 songs: 2 artists you listen to" in p.inner_text("#libStat")
    p.click("#addArtists")
    expect(log).to_contain_text("Done. Added 0 songs.")
    app.hold = "media.example"
    p.fill("#artists", "Huge Name")
    p.click("#addArtists")
    expect(log).to_contain_text("Huge Name: listening")
    p.click("#stopAdd")
    app.release()
    expect(log).to_contain_text("Stopped. Kept the")
    assert p.is_enabled("#addArtists") and not p.locator("#stopAdd").is_visible()
    app.open()
    p.wait_for_function("songs.size >= 8")
    app.close()
    return "several artists at once, song limit, unknown names, repeats, stopping and saving"


def section_playlist(browser):
    app = App(browser)
    p = app.page
    p.click("[data-view=playlist]")
    status = p.locator("#plStatus")
    for link, message in [
        ("", "Paste a playlist link first"), ("https://example.com/playlist/1", "isn't a playlist link"),
        ("https://www.google.com/search?q=my+playlist", "search results page"),
        ("https://music.apple.com/us/library/playlist/p.abc", "your own Apple Music library"),
        ("https://www.youtube.com/playlist?list=x", "doesn't let other websites read playlists"),
        ("https://www.deezer.com/us/playlist/404", "couldn't open that playlist")]:
        p.fill("#plLink", link)
        p.click("#plFind")
        expect(status).to_contain_text(message)
        p.wait_for_function("!plBusy")
    load = "async link => { document.querySelector('#plLink').value = link; const r = await loadPlaylist({}); return [r.name, r.ids.length, r.missed.length]; }"
    # Spotify and Apple links go through the helper. Only the link is sent.
    helper = ("crate-spotify.logankramer032007.workers.dev", "/")
    app.extra[helper] = {"name": "Road", "tracks": [{"title": "Seed 1", "artist": "Seed Artist"}, {"title": "Nearby One", "artist": "Nearby"},
                                                   {"title": "Apple One", "artist": "Apple Only"}, {"title": "Not Anywhere", "artist": "Nobody"}]}
    spotify = "https://open.spotify.com/playlist/" + "a" * 22
    for link in (spotify, "https://music.apple.com/us/playlist/road/pl.u-1"):
        assert p.evaluate(load, link) == ["Road", 3, 1]
    asked = [q for h, _, q, _ in app.seen if h == helper[0]]
    assert asked[0] == {"url": spotify}, asked
    app.extra[helper] = {"error": "down"}
    assert "copy the songs instead" in p.evaluate("link => { document.querySelector('#plLink').value = link; return loadPlaylist({}).catch(e => e.message); }", spotify)
    # A Deezer link needs no helper, and leads to a list.
    p.fill("#plLink", "https://www.deezer.com/us/playlist/55")
    p.click("#plFind")
    p.wait_for_selector("#plList .t", timeout=30000)
    p.wait_for_function("!plBusy", timeout=30000)
    assert "Night Mix" in p.inner_text("#plSummary")
    found = p.locator("#plList .a").all_text_contents()
    assert found and not any(re.match("Seed Artist|Nearby|Midway", a) for a in found), found
    app.close()
    return "Deezer, Spotify and Apple links, rejected links and a failed helper"


def section_size(browser):
    app = App(browser)
    p = app.page
    app.add(100)
    p.click(".settings:visible summary")
    p.uncheck("#skipUnder")
    p.fill("#underNum", "10k")
    assert p.evaluate("levelNow().max") == 10000 and p.input_value("#underNum2") == "10,000"
    app.search(100)
    names = app.artists()
    assert "Huge Name" not in names and {"Nearby", "Midway"} <= set(names), names
    assert "Under 10,000 fans." in p.inner_text("#findStatus")
    assert "9K fans" in p.locator("#resultList .drow", has_text="Nearby").inner_text()
    p.fill("#underNum", "1000")
    app.forget()
    app.search(100)
    assert app.artists()[0] and "Only found 1 artists that small" in p.inner_text("#findStatus"), p.inner_text("#findStatus")
    p.check("#skipUnder")
    app.forget()
    app.search(100)
    assert "Huge Name" in app.artists(), app.artists()
    app.close()
    return "artist size limits filter results, say when they run short, and switch off"


def section_offline(browser_type):
    """Needs a real server: the service worker has to install, then answer with the server gone."""
    manifest = json.loads((root / "manifest.webmanifest").read_text())
    assert manifest["display"] == "standalone" and all((root / i["src"]).is_file() for i in manifest["icons"])
    core = json.loads(re.search(r"const CORE = (\[.*?\]);", (root / "sw.js").read_text()).group(1))
    assert not [f for f in core if f != "./" and not (root / f).is_file()], "One missing file cancels the whole offline copy"

    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *_):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=str(root)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://localhost:{server.server_port}/"
    try:
        with tempfile.TemporaryDirectory() as profile:
            context = browser_type.launch_persistent_context(
                profile, executable_path=shutil.which("chromium"),
                args=OFFLINE)
            # The app skips its service worker under automation.
            context.add_init_script("Object.defineProperty(Navigator.prototype, 'webdriver', {get: () => false})")
            p = context.pages[0]
            p.set_default_timeout(12000)
            p.goto(url)
            p.evaluate("navigator.serviceWorker.ready.then(() => 1)")
            p.wait_for_function("async n => (await (await caches.open('crate-shell-v5')).keys()).length >= n", arg=len(core))
            p.evaluate("""() => {
              const e = new Event("beforeinstallprompt", {cancelable:true});
              e.prompt = () => { window.asked = true; }; e.userChoice = Promise.resolve({outcome:"accepted"});
              window.dispatchEvent(e);
            }""")
            p.click("#installApp")
            p.wait_for_function("window.asked && document.querySelector('#installApp').classList.contains('hidden')")
            p.evaluate("saveSong({id:'dz:1', title:'Kept', artist:'Someone', source:'deezer', emb:new Float32Array([1,0])})")
            server.shutdown()
            server.server_close()
            errors = []
            p.on("pageerror", lambda e: errors.append(str(e)))
            p.goto(url)
            p.wait_for_function("typeof songs !== 'undefined' && songs.size === 1")
            p.click("[data-view=library]")
            assert "1 song" in p.inner_text("#libStat") and not errors, errors
            context.close()
    finally:
        server.server_close()
    return "install files, install button, and opening with the server switched off"


def section_keys(browser):
    """Libraries, ratings and history are saved under these keys. A changed key would lose them."""
    app = App(browser)
    p = app.page
    wrong = p.evaluate(r"""() => {
      // The rules as they were when people's data was saved. Never update this copy.
      const norm = (s = "") => s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
      const head = n => String(n || "").split(/,|&| feat\.?| ft\.?| x | with /i)[0].trim();
      const song = c => norm(c.title.replace(/\(.*?\)|\[.*?\]/g, "")) + "|" + norm(head(c.artist));
      const saved = s => { const title = s.title.replace(/\s+[-–—]\s+(?:(?:19|20)\d\d\s+)?remaster(?:ed)?.*$/i, ""), k = song({title, artist:s.artist});
        return k.startsWith("|") ? title.trim().toLowerCase() + k : k; };
      const wrong = [], same = (a, b, what) => { if (a !== b) wrong.push([what, a, b]); };
      const latin = ["Beyoncé", "Sigur Rós", "Ø", "ß", "Mø & Friends", "P!nk", "!!!", "†††", "AC/DC", "Łona", "Guns N’ Roses", "ﬁne", "Ｆｕｌｌ", "½ Man", "", "❤️", "Dreams - 2004 Remaster", "(Intro)",
        "Tyler, The Creator", "JAY-Z x Kanye", "Song (feat. B) [Live]", "Đorđe", "Ænima", "Motörhead 1977"];
      // Every Latin letter, mark and symbol below U+0370, in random strings.
      let n = 1; const next = m => (n = (n * 48271) % 2147483647) % m;
      const abc = [...Array(0x370 - 0x20)].map((_, i) => String.fromCharCode(i + 0x20)).filter(c => /[\p{Script=Latin}\p{Mn}\p{P}\p{S}\p{N} ]/u.test(c));
      for (let i = 0; i < 4000; i++) latin.push(Array.from({length:1 + next(14)}, () => abc[next(abc.length)]).join(""));
      const foreign = ["夜に駆ける", "ガラス", "Лето", "米津玄師", "아이유", "نور", "LADY 恋", "愛 Part 2", "YOASOBI (ヨアソビ)"];
      const names = [...latin, ...foreign];
      for (const t of latin) same(primaryArtist(t), norm(head(t)), "artist " + t);
      for (const t of names) if (norm(t)) same(window.eval("norm")(t), norm(t), "text " + t);
      names.forEach((title, i) => { const s = {title, artist:names[(i * 7 + 3) % names.length]};
        same(recording(s), saved(s), "rating " + title);
        if (!foreign.includes(title) && !foreign.includes(s.artist)) same(songKey(s), song(s), "song " + title); });
      return wrong;
    }""")
    assert not wrong, (len(wrong), wrong[:5])
    # A dislike and a liked artist saved before names in other scripts had keys of their own.
    p.evaluate("""() => localStorage.setItem("crate.taste", JSON.stringify({likes:["dz:5"], passes:[], traits:{}, banned:["nearby"], liked:{"":"米津玄師", midway:"Midway"},
      hidden:[{id:"am:1", title:"ガラス", artist:"YOASOBI", key:"ガラス|yoasobi"}, {id:"am:2", title:"夜", artist:"宇多田ヒカル", key:"夜|"}]}))""")
    app.open()
    assert p.evaluate("""() => [blocked({id:"dz:1", title:"ガラス", artist:"YOASOBI"}), blocked({id:"dz:2", title:"夜", artist:"宇多田ヒカル"}),
      blocked({id:"dz:3", title:"x", artist:"Nearby"}), blocked({id:"dz:4", title:"夜", artist:"YOASOBI"}), taste.liked]""") == [
        True, True, True, False, {"midway": "Midway", "米津玄師": "米津玄師"}]
    app.close()
    return "saved keys unchanged for 4,000 Latin names, and older dislikes and likes still apply"


def section_match(browser):
    app = App(browser)
    ok = app.page.evaluate("""() => {
      const t = (title, artist) => ({title, artist});
      const yes = [["Dreams - 2004 Remaster", "Fleetwood Mac", "Dreams", "Fleetwood Mac"], ["One Kiss (with Dua Lipa)", "Calvin Harris", "One Kiss", "Calvin Harris"],
        ["Lemon", "米津玄師", "Lemon", "Kenshi Yonezu"], ["夜に駆ける", "YOASOBI", "夜に駆ける", "YOASOBI"], ["Lovely Day", "Bill Withers", "Lovely Day (Single)", "Bill Withers"],
        ["Creep", "", "Creep", "Radiohead"], ["Zombie", "The Cranberries", "Zombie", "Cranberries"]];
      const no = [["Rare Song", "Small Band", "Faraway One", "Faraway"], ["Dreams", "Fleetwood Mac", "Dreams", "The Karaoke Crew"], ["Dreams", "The Band", "Dreams", "The Karaoke Crew"],
        ["夜に駆ける", "YOASOBI", "群青", "YOASOBI"], ["Creep", "", "Karma Police", "Radiohead"]];
      return [yes.map(r => sameEnough(t(r[0], r[1]), t(r[2], r[3]))), no.map(r => sameEnough(t(r[0], r[1]), t(r[2], r[3])))];
    }""")
    assert ok == [[True] * 7, [False] * 5], ok
    # A file with titles and no artist column used to search for the word "undefined".
    assert app.page.evaluate("async () => (await resolveTrack({title:'Nearby One', artist:''}))?.title") == "Nearby One"
    app.close()
    return "playlist songs accept other releases and refuse other songs"


def section_cancel(browser):
    """Cancelling while genre answers are slow. MusicBrainz never answers here."""
    app = App(browser)
    p = app.page
    app.add(100)
    app.add(300, 400, 500, discovered=True)
    app.hold = "musicbrainz.org"
    waits = {}
    for stage, forget, text in [("genre checks", ["nearby"], "Checking what kind"), ("reading the song", ["seed artist"], "Reading your song"),
                                ("listeners", ["seed artist"], "Seeing what people")]:
        p.evaluate("""([keys, stage]) => {
          for (const n of ["seed artist", "nearby", "midway", "faraway"]) mbCache[n] = {tags:[["shoegaze", 1]], begin:null, cur:true, id:null, found:true};
          for (const k of keys) delete mbCache[k];
          recentLists = []; breakdowns.clear(); mbChain = Promise.resolve(); picked = ["dz:100"];
          // For the listener step, let the song be read first and only then forget the artist.
          window.origDescribe ||= describeSong;
          describeSong = stage === "listeners" ? async id => { mbCache["seed artist"] = {tags:[["shoegaze", 1]], begin:null, cur:true, id:null, found:true};
            const b = await origDescribe(id); delete mbCache["seed artist"]; return b; } : origDescribe;
        }""", [forget, stage])
        p.click("#find")
        expect(p.locator("#findStatus")).to_contain_text(text)
        p.wait_for_timeout(200)
        waits[stage] = p.evaluate("""async () => { const t = performance.now(); document.querySelector("#cancelFind").click(); await findRun; return performance.now() - t; }""")
        assert p.inner_text("#findStatus").startswith(("Search cancelled", "Stopped")) and not p.evaluate("finding")
    assert max(waits.values()) < 1000, waits
    app.release()
    app.close()
    return "cancel takes effect in " + ", ".join(f"{ms:.0f} ms ({k})" for k, ms in waits.items())


def section_traits(browser):
    app = App(browser)
    result = app.page.evaluate("""async () => {
      let n = 7; const next = () => (n = (n * 48271) % 2147483647) / 2147483647 - .5;
      const vec = () => unit(Float32Array.from({length:512}, next));
      for (let i = 0; i < 10000; i++) songs.set("t" + i, {id:"t" + i, title:"T" + i, artist:"A" + i, emb:vec()});
      libVersion++;
      traitVecs = ALL_TRAITS.map(vec);
      let longest = 0, last = performance.now(), on = true;
      const tick = () => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; if (on) setTimeout(tick); };
      setTimeout(tick);
      const vecs = await getTraitVecs();
      await breathe(); tick(); on = false;
      const gap = longest, t = performance.now(), got = traitStats(vecs), rest = performance.now() - t;
      // The same numbers worked out in one go, from fresh copies so nothing is reused.
      traitStatsCache = null; const cold = performance.now();
      for (const [id, s] of songs) songs.set(id, {...s, emb:s.emb.slice()});
      const want = traitStats(vecs), before = performance.now() - cold;
      return {equal:JSON.stringify(got) === JSON.stringify(want), gap, rest, before};
    }""")
    assert result["equal"], "Trait statistics changed"
    assert result["gap"] < result["before"] / 2, result
    app.close()
    return f"10,000 songs: same statistics, longest pause {max(result['gap'], result['rest']):.0f} ms instead of {result['before']:.0f} ms"


# ---------- faults found in the app and fixed ----------
# Each returns something false when the app behaves, or a sentence describing what it did instead.
# The docstring gives the place in the code and how to see it by hand.
def bug_non_latin_same_song(app):
    """js/tools.js norm, js/catalog.js songKey, js/search.js ensureSong. Have one Japanese song in the library, then pick another by a different artist."""
    ids = app.page.evaluate("""async () => {
      const song = (id, title, artist) => ({id, title, artist, source:"deezer", previewUrl:"https://media.example/50/x.wav", emb:new Float32Array([1,0])});
      await saveSong(song("dz:1", "夜に駆ける", "米津玄師"));
      return ensureSong(song("dz:2", "花に亡霊", "宇多田ヒカル"));
    }""")
    return ids != "dz:2" and "picking one Japanese song returned a different one that was already in the library"


def bug_non_latin_search(app):
    """js/search.js libSearch input handler (q.length < 2), js/catalog.js searchSongs. Type an artist name in Japanese, Korean, Cyrillic or Arabic."""
    app.page.fill("#libSearch", "宇多田ヒカル")
    app.page.wait_for_timeout(500)
    asked = any(h == "api.deezer.com" for h, *_ in app.seen)
    return not asked and "typing a name in Japanese never searches the catalogs"


def bug_non_latin_never_shown(app):
    """js/ranking.js pickArtists, keys filter(k => k && ...). Search when the closest song is by an artist with a Japanese name."""
    app.add(100)
    app.add(500, discovered=True)
    app.page.evaluate("async () => { await saveSong({...songs.get('dz:100'), id:'dz:9', title:'夜に駆ける', artist:'米津玄師', discovered:true}); }")
    app.search(100)
    return "米津玄師" not in app.artists() and "an artist with a Japanese name is never recommended, even with an identical sound"


def bug_same_name_fans(app):
    """js/catalog.js deezerArtist, deezerRelated. Set an artist-size limit, then search near an artist who shares a name with a small one."""
    app.extra[("api.deezer.com", "/search/artist")] = {"data": [{"id": 6, "name": "Famous", "nb_fan": 8000000}, {"id": 66, "name": "Famous", "nb_fan": 40}]}
    n = app.page.evaluate("async () => { await lookupFans(['Famous']); return fans.famous; }")
    return n != 8000000 and f"an artist with 8,000,000 fans was recorded with {n}, so the artist-size filter treats them as tiny"


def bug_last_track_pause(app):
    """js/player.js step. Play the last song of a list, press next on the lock screen or headphones, then press pause on the page. The first song and previous do the same."""
    p = app.page
    p.evaluate("""() => { const s = {id:"dz:300", title:"Only", artist:"Nearby", source:"audius", previewUrl:"https://media.example/12/long.wav"};
      P.queue = [s]; playAt(0); P.el.loop = true; }""")
    p.wait_for_function("P.playing && P.el.currentTime > 0")
    p.evaluate("lockScreen.nexttrack()")
    p.click("#pPlay")
    p.wait_for_timeout(200)
    return p.evaluate("!P.el.paused && !P.playing") and "after pressing next on the last song, music keeps playing and the pause button no longer stops it"


def bug_lock_screen_pause(app):
    """js/player.js setActionHandler pause and play, both pauseResume. Pause from the lock screen, then send pause again."""
    p = app.page
    p.evaluate("""() => { P.queue = [{id:"dz:300", title:"Only", artist:"Nearby", source:"audius", previewUrl:"https://media.example/12/long.wav"}]; playAt(0); P.el.loop = true; }""")
    p.wait_for_function("P.playing")
    p.evaluate("lockScreen.pause()")
    p.wait_for_function("!P.playing")
    p.evaluate("lockScreen.pause()")
    p.wait_for_timeout(200)
    return p.evaluate("!P.el.paused") and "a second pause from headphones or the lock screen starts the music again"


def bug_trail_lost(app):
    """js/search.js renderTrail. Dig twice, and while the search is still running tap the first trail step."""
    left = app.page.evaluate("""() => {
      digTrail = [{ids:["dz:100"], focus:[], lean:[]}, {ids:["dz:300"], focus:[], lean:[]}];
      renderTrail(); finding = true;
      document.querySelector("#digTrail button.crumb").click();
      finding = false; return digTrail.length;
    }""")
    return left != 2 and "tapping a trail step during a search is refused, but the steps after it are deleted anyway"


def bug_batch_one_drop(app):
    """js/library.js addArtists handler, the TypeError branch. Add two artists while one preview's connection drops."""
    p = app.page
    app.gone = {"/20/am9000.wav"}
    p.click("[data-view=library]")
    p.fill("#artists", "Apple Only\nNearby")
    p.click("#addArtists")
    p.wait_for_function("!adding && document.querySelector('#addLog').textContent.includes('Done')")
    n = p.evaluate("songs.size")
    return n != 4 and f"one dropped preview ended the whole batch ({n} of 4 songs added) and blamed the browser"


def bug_added_artist_still_new(app):
    """js/library.js addArtists handler, songs.has(r.id). Add an artist by name after Crate has already heard those songs while searching."""
    p = app.page
    app.add(300, 301, discovered=True)
    p.click("[data-view=library]")
    p.fill("#artists", "Nearby")
    p.click("#addArtists")
    p.wait_for_function("!adding && document.querySelector('#addLog').textContent.includes('Done')")
    return not p.evaluate("myArtists().has('nearby')") and "adding an artist Crate had already discovered does nothing, so they still count as new to you"


def bug_wrong_playlist_song(app):
    """js/playlists.js resolveTrack, || list[0]. Import a playlist with a song Deezer lacks but whose words match something else."""
    app.extra[("api.deezer.com", "/search/track")] = lambda q: {"data": [] if "track:" in q["q"] else [dz(500)]}
    got = app.page.evaluate("async () => (await resolveTrack({title:'Rare Song', artist:'Small Band'}))?.title")
    return got and f'a playlist song missing from Deezer was replaced by an unrelated one ("{got}") instead of being listed as not found'


def bug_long_playlist(app):
    """js/playlists.js deezerPlaylist and renderPlaylistSummary. Paste a public Deezer playlist with over 400 songs."""
    app.extra[("api.deezer.com", "/playlist/9/tracks")] = lambda q: {"data": [dz(100), dz(300), dz(400)] * 33 + [dz(500)], "next": "more"}
    text = app.page.evaluate("""async () => { document.querySelector("#plLink").value = "https://www.deezer.com/playlist/9";
      const pl = await loadPlaylist({}); renderPlaylistSummary(pl, await describePlaylist(pl)); return document.querySelector("#plSummary").textContent; }""")
    return "reads the first 400 songs" not in text and "a Deezer playlist longer than 400 songs is cut at 400 without saying so"


BUGS = {name[4:]: fn for name, fn in list(globals().items()) if name.startswith("bug_")}
SECTIONS = {name[8:]: fn for name, fn in list(globals().items()) if name.startswith("section_")}

if __name__ == "__main__":
    wanted = sys.argv[1:] or [*SECTIONS, "bugs"]
    unknown = set(wanted) - {*SECTIONS, "bugs"}
    if unknown:
        sys.exit(f"Unknown section: {', '.join(unknown)}. Choose from {', '.join([*SECTIONS, 'bugs'])}.")
    present = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=shutil.which("chromium"), args=["--autoplay-policy=no-user-gesture-required", *OFFLINE])
        for name in wanted:
            start = time.time()
            if name == "bugs":
                for bug, check in BUGS.items():
                    app = App(browser)
                    found = check(app)
                    app.context.close()
                    if found:
                        present.append(f"{bug}: {found}\n    {check.__doc__}")
                if not present:
                    print(f"bugs: {len(BUGS)} earlier faults stay fixed", flush=True)
            else:
                print(f"{name}: {SECTIONS[name](pw.chromium if name == 'offline' else browser)} passed ({time.time() - start:.1f}s)", flush=True)
        browser.close()
    if present:
        sys.exit("\n".join([f"{len(present)} fixed faults are back:", *("- " + line for line in present)]))
