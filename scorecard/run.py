"""Crate's scorecard: runs the real site in a real browser and scores what it recommends.

  python scorecard/run.py choose  --playlists 120        pick public playlists and save them
  python scorecard/run.py collect --store store.db       do every search once, saving lookups and fingerprints
  python scorecard/run.py score   --store store.db       score the versions in plan.json on the open playlists
  python scorecard/run.py score   --store store.db --locked   ...on the locked ones. Final checks only.
  python scorecard/run.py taste   --store store.db       two lists per favorite song, for the blind taste test
  python scorecard/run.py check                          is the sound model here the same as the site's?

What's real: all of Crate's own code, from finding artists to the final list, loaded from any commit.
What's stood in for: the internet answers from saved copies, so every version sees the same world, and the
sound model runs outside the browser because it's faster there. Apple and Audius are switched off (Apple allows
about 20 searches a minute), so songs come from Deezer. Chance and clocks are fixed so reruns match.
"""
import argparse
import asyncio
import base64
import json
import random
import re
import shutil
import sqlite3
import subprocess
import tempfile
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
ORIGIN = "http://localhost:3000/"
AGENT = "CrateScorecard/1.0 (https://github.com/logankramer032007-blip/crate)"
MODEL = "Xenova/larger_clap_music_and_speech"
TOP = 15
# Seconds between requests to each service. MusicBrainz asks for one a second.
PACE = {"api.deezer.com": 0.12, "musicbrainz.org": 1.1, "www.wikidata.org": 0.5, "query.wikidata.org": 1.5,
        "labs.api.listenbrainz.org": 1.0}
STYLES = ["alternative r&b", "late night r&b", "r&b chill", "neo soul", "emo", "midwest emo", "shoegaze", "indie rock",
          "bedroom pop", "hip hop", "house", "jazz", "metal", "folk", "synthpop"]
TYPES = {".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json"}


def norm(s):
    s = re.sub("[\u0300-\u036f]", "", unicodedata.normalize("NFKD", (s or "").lower()))
    return re.sub(r"[^a-z0-9]+", " ", s).strip()


def primary(name):
    """The main artist's key, as primaryArtist() makes it."""
    return norm(re.split(r",|&| feat\.?| ft\.?| x | with ", name or "", flags=re.I)[0].strip())


def b64(v):
    return base64.b64encode(np.asarray(v, np.float32).tobytes()).decode()


class Store:
    """Saved answers from the internet, and fingerprints of songs already heard."""

    def __init__(self, path):
        self.db = sqlite3.connect(path)
        self.db.execute("CREATE TABLE IF NOT EXISTS web (key TEXT PRIMARY KEY, body BLOB)")
        self.db.execute("CREATE TABLE IF NOT EXISTS sound (key TEXT PRIMARY KEY, vec BLOB)")

    def get(self, table, key):
        row = self.db.execute(f"SELECT * FROM {table} WHERE key = ?", (key,)).fetchone()
        return row and (zlib.decompress(row[1]) if table == "web" else np.frombuffer(row[1], np.float32))

    def put(self, table, key, value):
        body = zlib.compress(value) if table == "web" else np.asarray(value, np.float32).tobytes()
        self.db.execute(f"INSERT OR REPLACE INTO {table} VALUES (?, ?)", (key, body))
        self.db.commit()


class Net:
    """Every outside request goes through here: saved answer first, otherwise ask once, politely."""

    def __init__(self, store):
        self.store, self.live, self.failed = store, 0, 0
        self.locks, self.last, self.waiting = {}, {}, {}
        self.pool = ThreadPoolExecutor(16)

    def fetch(self, url):
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": AGENT}), timeout=40) as r:
            return r.read()

    async def ask(self, url):
        host = urllib.parse.urlsplit(url).netloc
        for n in range(6):
            async with self.locks.setdefault(host, asyncio.Lock()):
                wait = self.last.get(host, 0) + PACE.get(host, 0) - time.monotonic()
                if wait > 0:
                    await asyncio.sleep(wait)
                self.last[host] = time.monotonic()
            try:
                self.live += 1
                body = await asyncio.get_running_loop().run_in_executor(self.pool, self.fetch, url)
                if host == "api.deezer.com" and b'"code":4}' in body[:200]:
                    raise OSError("asked too fast")
                return body
            except urllib.error.HTTPError as e:
                if e.code in (400, 404):
                    return b"{}"
                await asyncio.sleep(min(60, float(e.headers.get("Retry-After") or 0) if (e.headers.get("Retry-After") or "").isdigit() else 3 * 2**n))
            except OSError:
                await asyncio.sleep(2 * 2**n)
        self.failed += 1
        return None

    async def text(self, url):
        saved = self.store.get("web", url)
        if saved is not None:
            return saved
        if url not in self.waiting:
            self.waiting[url] = asyncio.ensure_future(self.ask(url))
        body = await self.waiting[url]
        self.waiting.pop(url, None)
        if body is not None and self.store.get("web", url) is None:
            self.store.put("web", url, body)
        return body

    async def deezer(self, path, **q):
        body = await self.ask(f"https://api.deezer.com/{path}?{urllib.parse.urlencode(q)}")
        return json.loads(body) if body else {}


class Ears:
    """The same CLAP model and clips the site uses: 10 seconds around 35% and 65% of each preview."""

    def __init__(self, store, net):
        self.store, self.net, self.waiting = store, net, {}
        self.pool = ThreadPoolExecutor(2)
        self.audio = self.words = None

    def session(self, name):
        import onnxruntime as ort
        from huggingface_hub import hf_hub_download
        options = ort.SessionOptions()
        options.intra_op_num_threads = 2
        return ort.InferenceSession(hf_hub_download(MODEL, f"onnx/{name}_quantized.onnx"), options)

    def load(self):
        from transformers import AutoTokenizer, ClapFeatureExtractor
        self.prepare = ClapFeatureExtractor.from_pretrained(MODEL)
        self.tokens = AutoTokenizer.from_pretrained(MODEL)
        self.audio, self.words = self.session("audio_model"), self.session("text_model")

    def listen(self, sound):
        pcm = subprocess.run(["ffmpeg", "-v", "error", "-i", "pipe:0", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1"],
                             input=sound, capture_output=True).stdout
        x = np.frombuffer(pcm, np.float32)
        if len(x) < 48000:
            return None
        clip, total = 480000, 0
        starts = [0] if len(x) <= clip else [max(0, min(len(x) - clip, round(len(x) * c - clip / 2)))
                                            for c in ([0.35, 0.65] if len(x) < 48000 * 40 else [0.25, 0.5, 0.75])]
        for s in starts:
            f = self.prepare(x[s:s + clip], sampling_rate=48000, return_tensors="np", padding="repeatpad", truncation="rand_trunc")
            v = self.audio.run(["audio_embeds"], {"input_features": f["input_features"].astype(np.float32)})[0][0]
            total = total + v / np.linalg.norm(v)
        return total / np.linalg.norm(total)

    def read(self, texts):
        t = self.tokens(texts, padding=True, truncation=True, return_tensors="np")
        want = {i.name for i in self.words.get_inputs()}
        v = self.words.run(["text_embeds"], {k: x.astype(np.int64) for k, x in t.items() if k in want})[0]
        return v / np.linalg.norm(v, axis=1, keepdims=True)

    async def song(self, key):
        """Fingerprint of a Deezer song, or None if it has no preview. Links expire, so always ask for a new one."""
        got = self.store.get("sound", key)
        if got is None:
            if key not in self.waiting:
                self.waiting[key] = asyncio.ensure_future(self.hear(key))
            got = await self.waiting[key]
            self.waiting.pop(key, None)
        return got if got is not None and len(got) else None

    async def hear(self, key):
        track = await self.net.deezer(f"track/{key.removeprefix('dz:')}")
        sound = await self.net.ask(track["preview"]) if track.get("preview") else None
        v = await asyncio.get_running_loop().run_in_executor(self.pool, self.listen, sound) if sound and sound != b"{}" else None
        if v is not None or (track.get("id") and not track.get("preview")):
            self.store.put("sound", key, [] if v is None else v)
        return v

    async def text(self, texts):
        out = {t: self.store.get("sound", "text:" + t) for t in texts}
        new = [t for t, v in out.items() if v is None]
        if new:
            for t, v in zip(new, await asyncio.get_running_loop().run_in_executor(self.pool, self.read, new)):
                self.store.put("sound", "text:" + t, v)
                out[t] = v
        return [out[t] for t in texts]


# Before the page loads: the same "random" numbers and clock every time, no waiting, no giving up early.
STEADY = """
(() => {
  let n = 20261225, now = 1782000000000;
  Math.random = () => { n = (n + 0x6D2B79F5) | 0; let t = Math.imul(n ^ (n >>> 15), 1 | n); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  Date.now = () => ++now;
  const real = window.setTimeout.bind(window);
  window.setTimeout = (f, ms = 0, ...a) => real(f, ms >= 3000 ? ms * 200 : ms >= 200 ? 0 : ms, ...a);
  AbortSignal.timeout = () => new AbortController().signal;
})();
"""
# After it loads: stand in for the sound model and nothing else.
STANDINS = """() => {
  const vec = s => new Float32Array(Uint8Array.from(atob(s), c => c.charCodeAt(0)).buffer);
  ask = async (type, {text, texts} = {}) => {
    if (type === "load") return;
    if (type === "text") return vec((await cardText([text]))[0]);
    if (type === "texts") return (await cardText(texts)).map(vec);
    throw Error("The scorecard has no stand-in for " + type);
  };
  fetchPreview = async s => { const v = await cardHear(String(s.id)); return v && vec(v); };
  decodeToChunks = async v => [v];
  embedChunks = async ([v]) => v.slice();
  measureBuffer = async () => null;  // tempo and loudness only word the write-up
  // The site looks up every artist it hears ahead of time. Same answers, but thousands of wasted requests here.
  for (let i = 0; i < 400; i++) mbWarm.add(i);
}"""
SEARCH = """async ({tracks}) => {
  const b64 = v => toB64(Float32Array.from(v));
  tab = "lib"; picked = [];
  for (const t of tracks) picked.push(await ensureSong({...fromDeezer(t), previewUrl:"saved"}));
  await findSongs(false);
  if (!lastSearch) return {error: $("findStatus")?.textContent || "The search returned nothing"};
  const {groups} = lastSearch.state;
  await lookupFans(groups.map(g => g.name));
  return {
    picks: groups.map(g => ({key:g.key, name:g.name, fans:fans[g.key] ?? null, id:String(g.songs[0].s.id), title:g.songs[0].s.title, emb:b64(g.songs[0].s.emb)})),
    artists: [...new Set([...songs.values()].map(s => primaryArtist(s.artist)))], heard: songs.size,
  };
}"""


def site_at(ref, into):
    """The site's files from any commit or branch. An empty ref means the files here."""
    if not ref:
        return ROOT
    into.mkdir(parents=True, exist_ok=True)
    tar = subprocess.run(["git", "archive", ref], cwd=ROOT, capture_output=True, check=True).stdout
    subprocess.run(["tar", "x", "-C", str(into)], input=tar, check=True)
    return into


class Crate:
    def __init__(self, browser, net, ears, site, tweak="", hide=()):
        self.browser, self.net, self.ears, self.site, self.hide = browser, net, ears, site, {str(x) for x in hide}
        self.tweak = (HERE / "tweaks" / f"{tweak}.js").read_text() if tweak else ""

    async def answer(self, route, used):
        url = route.request.url
        if url.startswith(ORIGIN):
            file = self.site / (urllib.parse.urlsplit(url).path.lstrip("/") or "index.html")
            if file.is_file():
                return await route.fulfill(body=file.read_bytes(), content_type=TYPES.get(file.suffix, "application/octet-stream"))
            return await route.fulfill(status=404, body="")
        host = urllib.parse.urlsplit(url).netloc
        # Test playlists must not be findable, or a search could simply read out the answers.
        if m := re.match(r"https://api\.deezer\.com/playlist/(\d+)", url):
            if m[1] in self.hide:
                return await route.fulfill(body="", status=404)
        call = re.search(r"[&?]callback=(\w+)", url)
        if host in ("itunes.apple.com", "api.audius.co"):
            body = b'{"results":[],"data":[]}'
        elif host in PACE:
            url = re.sub(r"[&?](callback=\w+|output=jsonp)", "", url)
            used.add(url)
            body = await self.net.text(url)
            if body is not None and "/search/playlist" in url:
                found = json.loads(body)
                found["data"] = [p for p in found.get("data", []) if str(p.get("id")) not in self.hide]
                body = json.dumps(found).encode()
        else:
            return await route.abort()
        if body is None:
            return await route.abort()
        if call:
            body = call[1].encode() + b"(" + body + b")"
        await route.fulfill(body=body, content_type="text/javascript" if call else "application/json",
                            headers={"Access-Control-Allow-Origin": "*"})

    async def search(self, tracks):
        context = await self.browser.new_context(service_workers="block")
        used, errors = set(), []
        try:
            page = await context.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))

            async def handle(route):
                try:
                    await self.answer(route, used)
                except Exception as e:  # the page closed while an answer was on its way
                    if "closed" not in str(e).lower():
                        errors.append(repr(e))

            async def hear(key):
                v = await self.ears.song(key)
                return None if v is None else b64(v)

            async def read(texts):
                return [b64(v) for v in await self.ears.text(texts)]

            await page.route("**/*", handle)
            await page.expose_function("cardHear", hear)
            await page.expose_function("cardText", read)
            await page.add_init_script(STEADY)
            await page.goto(ORIGIN, wait_until="load")
            await page.evaluate(STANDINS)
            if self.tweak:
                await page.evaluate(self.tweak)
            got = await asyncio.wait_for(page.evaluate(SEARCH, {"tracks": tracks}), 1500)
            got["lookups"] = len(used)
            got["slow"] = sum("musicbrainz.org" in u for u in used)
            if errors:
                got["page_errors"] = errors[:3]
            return got
        except asyncio.TimeoutError:
            return {"error": "Took over 25 minutes"}
        except Exception as e:
            return {"error": str(e)[:300]}
        finally:
            await context.close()


# --- Scores ---
def grade(got, hidden):
    """Numbers for one search. Nothing here knows which version made the list."""
    picks = got["picks"][:TOP]
    keys = [p["key"] for p in picks]
    E = np.stack([np.frombuffer(base64.b64decode(p["emb"]), np.float32) for p in picks])
    alike = E @ E.T
    pairs = alike[np.triu_indices(len(E), 1)]
    known = [p["fans"] for p in picks if p["fans"] is not None]
    return {"matches": len(set(hidden) & set(keys)), "found": len(set(hidden) & set(got["artists"])),
            "variety": float(1 - pairs.mean()) if len(pairs) else 0.0,
            "small": sum(f < 100_000 for f in known) / len(known) if known else None,
            "heard": got["heard"], "slow": got["slow"], "artists": keys}


def gap(a, b, seed=0):
    """Average difference b - a over the same searches, with the range chance alone would explain."""
    d = np.array(b, float) - np.array(a, float)
    boot = np.random.default_rng(seed).choice(d, (4000, len(d))).mean(1)
    low, high = np.percentile(boot, [2.5, 97.5])
    return {"gain": float(d.mean()), "low": float(low), "high": float(high),
            "verdict": "better" if low > 0 else "worse" if high < 0 else "no clear difference"}


def summarize(runs):
    """runs: {version: {playlist: grades}}. Only playlists every version finished are compared."""
    names = list(runs)
    both = sorted(set.intersection(*(set(r) for r in runs.values())))
    out = {"playlists": len(both), "versions": {}}
    for name in names:
        g = [runs[name][p] for p in both]
        avg = lambda k: float(np.mean([x[k] for x in g if x[k] is not None])) if g else 0.0
        every = [a for x in g for a in x["artists"]]
        out["versions"][name] = {**{k: avg(k) for k in ("matches", "found", "variety", "small", "heard", "slow")},
                                 "different": len(set(every)) / max(1, len(every))}
        if name != names[0] and g:
            out["versions"][name]["versus"] = gap([runs[names[0]][p]["matches"] for p in both], [x["matches"] for x in g])
    return out


def table(s, title):
    head = ["Version", "Matches in top 15", f"vs {next(iter(s['versions']))}", "Verdict", "Found at all", "Variety", "Smaller artists", "Different artists", "Songs heard", "Slow lookups"]
    lines = [f"### {title}: {s['playlists']} playlists", "", "| " + " | ".join(head) + " |", "|" + " --- |" * len(head)]
    for name, v in s["versions"].items():
        c = v.get("versus")
        lines.append("| " + " | ".join([name, f"{v['matches']:.2f}", f"{c['gain']:+.2f} ({c['low']:+.2f} to {c['high']:+.2f})" if c else "",
                     c["verdict"] if c else "", f"{v['found']:.2f}", f"{v['variety']:.2f}", f"{v['small']:.0%}", f"{v['different']:.0%}",
                     f"{v['heard']:.0f}", f"{v['slow']:.0f}"]) + " |")
    return "\n".join(lines) + "\n"


# --- Commands ---
async def choose(net, want, rng):
    """Playlists made by listeners, each with one song to search from and the rest of its artists hidden."""
    out, seen, per = [], set(), want // len(STYLES)
    for style in STYLES:
        got = 0
        for p in (await net.deezer("search/playlist", q=style, limit=80)).get("data", []):
            if got >= per:
                break
            who = (p.get("user") or {}).get("name", "")
            if p["id"] in seen or who in seen or not 15 <= p.get("nb_tracks", 0) <= 120 or "deezer" in who.lower():
                continue
            tracks = [t for t in (await net.deezer(f"playlist/{p['id']}/tracks", limit=120)).get("data", []) if t.get("preview")]
            artists = {primary(t["artist"]["name"]) for t in tracks} - {""}
            if len(artists) < 10:
                continue
            seen.update({p["id"], who})
            t = rng.choice([t for t in tracks if primary(t["artist"]["name"])])
            song = {"id": t["id"], "title": t["title"], "artist": {"name": t["artist"]["name"]}, "album": {"title": t["album"]["title"]}}
            # Every third playlist of each style is locked: never used while making changes.
            out.append({"id": p["id"], "style": style, "locked": got % 3 == 2, "song": song,
                        "hidden": sorted(artists - {primary(t["artist"]["name"])})})
            got += 1
        print(f"{style}: {got}", flush=True)
    return out


async def search_all(crate, jobs, tabs, until, label):
    """Run searches a few at a time. jobs: [(key, tracks)]. Returns {key: result}."""
    out, queue, n = {}, list(jobs), len(jobs)

    async def tab():
        while queue and time.monotonic() < until:
            key, tracks = queue.pop(0)
            began = time.monotonic()
            out[key] = await crate.search(tracks)
            r = out[key]
            print(f"{label} {len(out)}/{n} {time.monotonic() - began:.0f}s", r.get("error") or f"{len(r['picks'])} picks, {r['heard']} songs heard", *r.get("page_errors", []), flush=True)

    await asyncio.gather(*(tab() for _ in range(tabs)))
    return out


async def check(browser, ears):
    """The real worker in the browser against the stand-in here, on the same sound and words."""
    import io
    import wave
    t = np.arange(48000 * 30) / 48000
    beat = (np.sin(2 * np.pi * 2 * t) > 0.6) * np.random.default_rng(1).normal(0, 0.2, len(t))
    x = 0.2 * np.sin(2 * np.pi * 220 * t) + 0.15 * np.sin(2 * np.pi * (330 + 40 * np.sin(t)) * t) + beat
    f = io.BytesIO()
    with wave.open(f, "wb") as w:
        w.setparams((1, 2, 48000, 0, "NONE", "NONE"))
        w.writeframes((np.clip(x, -1, 1) * 32767).astype(np.int16).tobytes())
    page = await browser.new_page()

    async def local(route):
        file = ROOT / (urllib.parse.urlsplit(route.request.url).path.lstrip("/") or "index.html")
        await route.fulfill(body=file.read_bytes(), content_type=TYPES.get(file.suffix, "application/octet-stream")) if file.is_file() else await route.fulfill(status=404)

    await page.route(ORIGIN + "**", local)
    await page.goto(ORIGIN)
    words = "dreamy hazy music"
    real = await page.evaluate("""async ([sound, words]) => {
      const bytes = Uint8Array.from(atob(sound), c => c.charCodeAt(0)).buffer;
      return [toB64(await embedAudio(bytes)), toB64(await textVector(words))]; }""", [base64.b64encode(f.getvalue()).decode(), words])
    real = [np.frombuffer(base64.b64decode(v), np.float32) for v in real]
    scores = float(real[0] @ ears.listen(f.getvalue())), float(real[1] @ ears.read([words])[0])
    print(f"Same as the site's model: sound {scores[0]:.4f}, words {scores[1]:.4f} (1 is identical)")
    if min(scores) < 0.97:
        raise SystemExit("The stand-in doesn't match the site's sound model closely enough to trust.")


async def main(a):
    from playwright.async_api import async_playwright
    plan = json.loads((HERE / "plan.json").read_text())
    store = Store(a.store)
    net = Net(store)
    if a.step == "choose":
        got = await choose(net, a.playlists, random.Random(12))
        (HERE / "playlists.json").write_text("[\n" + ",\n".join(json.dumps(p, ensure_ascii=False) for p in got) + "\n]\n")
        return print(f"{len(got)} playlists, {sum(p['locked'] for p in got)} locked")
    ears = Ears(store, net)
    if not a.fake:
        ears.load()
    until = time.monotonic() + a.minutes * 60
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(executable_path=shutil.which("chromium") or None)
        if a.step == "check":
            return await check(browser, ears)
        lists = json.loads((HERE / "playlists.json").read_text())
        hide = [p["id"] for p in lists]
        with tempfile.TemporaryDirectory() as tmp:
            def version(name):
                v = plan["versions"][name]
                return Crate(browser, net, ears, site_at(v.get("ref"), Path(tmp) / norm(name).replace(" ", "-")), v.get("tweak", ""), hide)

            if a.step == "collect":
                name = next(iter(plan["versions"]))
                got = await search_all(version(name), [(p["id"], [p["song"]]) for p in lists], a.tabs, until, "collect")
                print(f"{len(got)} of {len(lists)} searches done, {net.live} live requests, {net.failed} gave up")
            elif a.step == "score":
                use = [p for p in lists if p["locked"] == a.locked]
                runs = {}
                for name in plan["final"] if a.locked else plan["versions"]:
                    got = await search_all(version(name), [(p["id"], [p["song"]]) for p in use], a.tabs, until, name)
                    bad = {k: r["error"] for k, r in got.items() if "error" in r or not r["picks"]} if got else {}
                    if len(got) < len(use) or len(bad) > len(use) / 10:
                        raise SystemExit(f"{name}: only {len(got) - len(bad)} of {len(use)} searches worked, too few to trust. {list(bad.values())[:3]}")
                    runs[name] = {p["id"]: grade(got[p["id"]], p["hidden"]) for p in use if p["id"] not in bad}
                s = summarize(runs)
                kind = "locked" if a.locked else "open"
                (HERE / "results").mkdir(exist_ok=True)
                (HERE / "results" / f"{kind}.json").write_text(json.dumps({"summary": s, "runs": runs}, ensure_ascii=False))
                text = table(s, f"{kind.capitalize()} playlists")
                (HERE / "results" / f"{kind}.md").write_text(text)
                print(text, f"\n{net.live} live requests, {net.failed} gave up")
            else:
                songs = []
                for q in plan["favorites"]:
                    found = (await net.deezer("search", q=q["title"] + " " + q["artist"], limit=15)).get("data", [])
                    t = next((t for t in found if t.get("preview") and primary(t["artist"]["name"]) == primary(q["artist"]) and norm(q["title"]) in norm(t["title"])), None)
                    print(q["title"], "-", q["artist"], "ok" if t else "NOT FOUND", flush=True)
                    if t:
                        songs.append({k: t[k] for k in ("id", "title")} | {"artist": {"name": t["artist"]["name"]}, "album": {"title": t["album"]["title"]}})
                for name in plan["favorite_artists"]:
                    found = (await net.deezer("search/artist", q=name, limit=5)).get("data", [])
                    who = next((x for x in found if primary(x["name"]) == primary(name)), None)
                    top = (await net.deezer(f"artist/{who['id']}/top", limit=10)).get("data", []) if who else []
                    fresh = [t for t in top if t.get("preview") and t["id"] not in {x["id"] for x in songs}][:plan["songs_per_artist"]]
                    print(name, [t["title"] for t in fresh] or "NOT FOUND", flush=True)
                    songs += [{k: t[k] for k in ("id", "title")} | {"artist": {"name": name}, "album": {"title": t["album"]["title"]}} for t in fresh]
                sides = {name: await search_all(version(name), [(s["id"], [s]) for s in songs], a.tabs, until, name) for name in plan["taste"]}
                tests = pair_up(songs, sides, random.Random(31))
                (HERE / "taste-lists.json").write_text(json.dumps({"versions": plan["taste"], "tests": tests}, ensure_ascii=False))
                print(f"{len(tests)} comparisons ready")


def pair_up(songs, sides, rng, each=5):
    """What the two versions disagree on, in random left/right order. Picks they share can't help you choose."""
    first, second = sides
    tests = []
    for s in songs:
        a, b = sides[first].get(s["id"], {}), sides[second].get(s["id"], {})
        if "error" in a or "error" in b or not a or not b:
            continue
        ka, kb = ({p["key"] for p in x["picks"]} for x in (a, b))
        brief = lambda x, other: [{"id": p["id"].removeprefix("dz:"), "title": p["title"], "artist": p["name"]} for p in x["picks"] if p["key"] not in other][:each]
        left, right = brief(a, kb), brief(b, ka)
        n = min(len(left), len(right))
        if n < 2:
            continue
        flip = rng.random() < 0.5
        lists = [right[:n], left[:n]] if flip else [left[:n], right[:n]]
        tests.append({"song": {"id": str(s["id"]), "title": s["title"], "artist": s["artist"]["name"]}, "lists": lists, "k": int(flip)})
    rng.shuffle(tests)
    return tests


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("step", choices=["choose", "collect", "score", "taste", "check"])
    ap.add_argument("--store", default=":memory:")
    ap.add_argument("--playlists", type=int, default=120)
    ap.add_argument("--locked", action="store_true")
    ap.add_argument("--tabs", type=int, default=4)
    ap.add_argument("--minutes", type=float, default=300)
    ap.add_argument("--fake", action="store_true", help=argparse.SUPPRESS)
    asyncio.run(main(ap.parse_args()))
