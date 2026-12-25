"""Does the graph find more songs people actually put together? The hidden-song test.

  python graph/evaluate.py --graph kg/ --work work/ --tags mbdump-derived.tar.bz2 --playlists 120 --out graph/results.json

Takes public playlists made by people, gives each search one song, and hides the rest. Then it compares how
many of the hidden artists reach the top 15, with and without the graph. Both arms use the same sound model,
the same Deezer and ListenBrainz leads, and the same ranking weights as app.js.

What it can't tell you: this is a copy of Crate's ranking, not the site itself. It leaves out the written
description match, producer lookups, playlist search (which would leak the answers) and anything Crate learned about you. A
hidden artist missing from the top 15 isn't always a bad pick either, so compare the arms, not the raw score.
"""
import argparse
import json
import random
import re
import subprocess
import tarfile
import time
import urllib.parse
import urllib.request
from pathlib import Path

import numpy as np

from build import norm, primary, rows, shard_of, text

TOP = 15
GRAPH_CLEAR = 0.3     # these mirror app.js
GRAPH_MAX, LISTENERS_MAX, RELATED_MAX, SONGS_EACH = 6, 10, 20, 2
CAP, W_LISTENERS, W_GRAPH = 0.65, 0.4, 0.35
# Two thirds are the styles the first graph grows from. The rest check it does no harm elsewhere.
QUERIES = ["alternative r&b", "late night r&b", "r&b chill", "sad r&b", "neo soul", "emo", "midwest emo", "emo revival",
           "shoegaze", "indie rock", "bedroom pop", "hip hop", "house", "jazz", "metal"]
ALG = "session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30"
AGENT = "CrateGraphTest/1.0 (https://github.com/logankramer032007-blip/crate)"


def related(kg, name):
    """Same as CrateGraph.related() for one seed: {artist key: (name, strength, style match or None)}."""
    key = primary(name)
    entry = json.loads((kg / f"{shard_of(key)}.json").read_text()).get(key)
    return {primary(r[0]): tuple(r[:3]) for r in entry["r"] if primary(r[0]) != key} if entry else {}


# Genre tags are read here only to test against; nothing from them is saved or published.
GENERIC = {"rock", "pop", "electronic", "alternative", "indie", "dance", "experimental", "instrumental"}
JUNK = re.compile(r"seen live|favou?rite|american|british|english|usa|\buk\b|canadian|australian|swedish|german|french"
                  r"|japanese|female|male|vocalist|singer|band|^\d+s?$|awesome|beautiful|love|best", re.I)


def genre_match(seed, other, near=None):
    """genreSim() in app.js. `near` is the graph's table of neighboring genres, or None without the graph."""
    if not seed or not other:
        return None
    hit = total = 0
    last = lambda t: t.split(" ")[-1]
    for t, x in seed.items():
        w = x * (0.4 if t in GENERIC else 1)
        total += w
        if t in other:
            hit += w * min(1, 0.4 + other[t])
            continue
        family = 0.3 if any(last(c) == last(t) and c not in GENERIC for c in other) else 0
        a = norm(t)
        close = max((near.get(a, {}).get(norm(c)) or near.get(norm(c), {}).get(a) or 0) for c in other) if near else 0
        hit += w * max(family, 0.6 * close)
    return min(1, hit / total)


def rank(sims, listeners, genre, graph=None):
    """Artists best first. sims: {key: closest song's similarity}. Mirrors rankOf() in app.js, shared cap included."""
    v = np.array(list(sims.values()))
    sd = v.std() or 1
    graph = graph or {}

    def boost(k):
        g = -0.1 if genre.get(k) is None else 1.4 * (genre[k] - 0.3)
        if listeners.get(k, 0) >= 0.15 or graph.get(k, 0) >= GRAPH_CLEAR:
            g = max(0, g)
        return min(CAP, g + W_LISTENERS * listeners.get(k, 0) + W_GRAPH * graph.get(k, 0))

    return sorted(sims, key=lambda k: (-(sims[k] / sd + boost(k)), k))


def compare(cases, seed=0):
    """Average scores for both arms, and a 95% range for the difference between them."""
    keys = ("hits", "found")
    arms = {a: {k: float(np.mean([c[a][k] for c in cases])) for k in keys} for a in ("before", "after")}
    gap = np.array([c["after"]["hits"] - c["before"]["hits"] for c in cases])
    boot = np.random.default_rng(seed).choice(gap, (4000, len(gap))).mean(1)
    low, high = np.percentile(boot, [2.5, 97.5])
    return {**arms, "playlists": len(cases), "covered": float(np.mean([c["covered"] for c in cases])),
            "gain": float(gap.mean()), "range": [float(low), float(high)],
            "verdict": "better" if low > 0 else "worse" if high < 0 else "no clear difference"}


class Artists:
    """MusicBrainz ids and tags by artist name, as mbArtist() reads them. Uses the downloads rather than
    thousands of requests. Where a name is shared, the artist with the most releases wins."""

    def __init__(self, work, tags):
        wanted, words = {}, {}
        with tarfile.open(tags) as tar:
            for m in tar:
                t = m.name.rsplit("/", 1)[-1]
                if t == "artist_tag":
                    for r in rows(tar.extractfile(m)):
                        if int(r[2]) > 0:
                            wanted.setdefault(int(r[0]), []).append((int(r[1]), int(r[2])))
                elif t == "tag":
                    words = {int(r[0]): text(r[1]).lower() for r in rows(tar.extractfile(m))}
        if not wanted or not words:
            raise SystemExit("No artist tags in the MusicBrainz download. Its format may have changed.")
        credit, release = np.load(work / "artist_credit_name.npy"), np.load(work / "release.npy")
        used = np.bincount(release[:, 1], minlength=credit[:, 0].max() + 1)
        output = np.bincount(credit[:, 1], weights=used[credit[:, 0]])
        self.known, best = {}, {}
        for line in open(work / "artist.tsv"):
            i, gid, name, _ = line.rstrip("\n").split("\t")
            i, key = int(i), primary(name)
            n = output[i] if i < len(output) else 0
            if not key or best.get(key, -1) >= n:
                continue
            best[key] = n
            top = sorted(((words[t], c) for t, c in wanted.get(i, []) if not JUNK.search(words[t])), key=lambda t: (-t[1], t[0]))[:8]
            self.known[key] = gid, {t: c / top[0][1] for t, c in top}

    def __call__(self, name):
        return self.known.get(primary(name), (None, {}))


class Web:
    def __init__(self, artist=None):
        self.last, self.top, self.artist = {}, {}, artist

    def get(self, url, wait=0.12):
        host = urllib.parse.urlsplit(url).netloc
        time.sleep(max(0, self.last.get(host, 0) + wait - time.time()))
        for n in range(4):
            try:
                with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": AGENT}), timeout=20) as r:
                    return r.read()
            except OSError:
                time.sleep(2 + 3 * n)
            finally:
                self.last[host] = time.time()
        return None

    def json(self, url, wait=0.12):
        body = self.get(url, wait)
        try:
            return json.loads(body) if body else {}
        except ValueError:
            return {}

    def ask_deezer(self, path, **q):
        for _ in range(6):
            got = self.json(f"https://api.deezer.com/{path}?{urllib.parse.urlencode(q)}")
            if got.get("error", {}).get("code") != 4:
                break
            time.sleep(6)  # asked too fast
        return got

    def deezer(self, path, **q):
        return self.ask_deezer(path, **q).get("data", [])

    def fresh(self, track):
        """The track with a working preview link. Deezer's links expire within minutes."""
        return {**track, "preview": self.ask_deezer(f"track/{track['id']}").get("preview")}

    def playlists(self, want, rng):
        out, per = [], want // len(QUERIES) + 1
        for q in QUERIES:
            got = 0
            for p in self.deezer("search/playlist", q=q, limit=60):
                if got >= per:
                    break
                # Skip Deezer's own playlists: the point is what listeners put together.
                if not 15 <= p.get("nb_tracks", 0) <= 120 or "deezer" in p.get("user", {}).get("name", "").lower():
                    continue
                tracks = [t for t in self.deezer(f"playlist/{p['id']}/tracks", limit=120) if t.get("preview")]
                artists = {primary(t["artist"]["name"]): t["artist"] for t in tracks if primary(t["artist"]["name"])}
                if len(artists) < 10:
                    continue
                start = rng.choice([t for t in tracks if primary(t["artist"]["name"])])
                out.append({"style": q, "id": p["id"], "seed": start, "hidden": sorted(set(artists) - {primary(start["artist"]["name"])})})
                got += 1
        rng.shuffle(out)  # so stopping early still covers every style
        return out[:want]

    def songs(self, name):
        key = primary(name)
        if key not in self.top:
            a = next((a for a in self.deezer("search/artist", q=name, limit=5) if primary(a["name"]) == key), None)
            self.top[key] = [t for t in self.deezer(f"artist/{a['id']}/top", limit=SONGS_EACH) if t.get("preview")] if a else []
        return self.top[key]

    def listeners(self, name):
        mbid = self.artist(name)[0]
        data = self.json(f"https://labs.api.listenbrainz.org/similar-artists/json?artist_mbids={mbid}&algorithm={ALG}", 1) if mbid else []
        if not isinstance(data, list) or not data:
            return {}
        top = data[0].get("score") or 1
        return {primary(a["name"]): (a["name"], a["score"] / top) for a in data[:60] if a.get("name")}


class Ears:
    """The same CLAP model the site uses, on three 10-second pieces of each preview."""

    def __init__(self, web):
        import onnxruntime as ort
        from huggingface_hub import hf_hub_download
        from transformers import ClapFeatureExtractor
        repo = "Xenova/larger_clap_music_and_speech"
        self.model = ort.InferenceSession(hf_hub_download(repo, "onnx/audio_model_quantized.onnx"))
        self.prepare = ClapFeatureExtractor.from_pretrained(repo)
        self.web, self.heard = web, {}

    def __call__(self, track):
        if track["id"] not in self.heard:
            v = self.listen(track) if track.get("preview") else None
            if v is None:
                return None  # not remembered, so a later try can succeed
            self.heard[track["id"]] = v
        return self.heard[track["id"]]

    def listen(self, track):
        mp3 = self.web.get(track["preview"])
        if not mp3:
            return None
        pcm = subprocess.run(["ffmpeg", "-v", "error", "-i", "pipe:0", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1"],
                             input=mp3, capture_output=True).stdout
        x = np.frombuffer(pcm, np.float32)
        parts = [x[i:i + 480000] for i in range(0, len(x), 480000) if len(x[i:i + 480000]) >= 240000]
        if not parts:
            return None
        vs = []
        for p in parts:
            f = self.prepare(p, sampling_rate=48000, return_tensors="np", padding="repeatpad", truncation="rand_trunc")
            v = self.model.run(["audio_embeds"], {"input_features": f["input_features"].astype(np.float32)})[0][0]
            vs.append(v / np.linalg.norm(v))
        v = np.mean(vs, 0)
        return v / np.linalg.norm(v)


def run_case(case, kg, web, ears):
    name = case["seed"]["artist"]["name"]
    key, hidden = primary(name), set(case["hidden"])
    target = ears(web.fresh(case["seed"]))
    if target is None:
        return "couldn't load the starting song"
    links = web.listeners(name)
    graph = related(kg, name)
    near = json.loads((kg / "index.json").read_text())["genres"]
    fans = {primary(a["name"]): a["name"] for a in web.deezer(f"artist/{case['seed']['artist']['id']}/related", limit=RELATED_MAX)}
    before = {**fans, **dict([(k, n) for k, (n, _) in links.items() if k not in fans][:LISTENERS_MAX])}
    extra = [(k, n) for k, (n, s, _) in graph.items() if s >= GRAPH_CLEAR and k not in before][:GRAPH_MAX]
    sims, called = {}, {}
    for k, n in {**before, **dict(extra)}.items():
        vs = [v for v in map(ears, web.songs(n)) if v is not None] if k and k != key else []
        if vs:
            sims[k], called[k] = max(float(v @ target) for v in vs), n
    base = {k: s for k, s in sims.items() if k in before}
    if not sims:
        return "no artists found to compare"
    strength = {k: s for k, (_, s) in links.items()}
    mine = web.artist(name)[1]
    tags = {k: web.artist(n)[1] for k, n in called.items()}
    a = rank(base, strength, {k: genre_match(mine, t) for k, t in tags.items()})
    # With the graph, clearly linked artists use its style match and skip the tag lookup, as on the site.
    styled = {k: s for k, (_, x, s) in graph.items() if x >= GRAPH_CLEAR and s is not None}
    b = rank(sims, strength, {**{k: genre_match(mine, t, near) for k, t in tags.items()}, **styled}, {k: x for k, (_, x, _) in graph.items()})
    score = lambda order: {"hits": len(hidden & set(order[:TOP])), "found": len(hidden & set(order))}
    return {"style": case["style"], "playlist": case["id"], "covered": bool(graph), "leads": len(base), "added": len(sims) - len(base), "before": score(a), "after": score(b)}


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--graph", type=Path, default=Path("kg"))
    ap.add_argument("--work", type=Path, required=True)
    ap.add_argument("--tags", required=True)
    ap.add_argument("--minutes", type=float, default=300, help="stop starting new playlists after this long")
    ap.add_argument("--playlists", type=int, default=120)
    ap.add_argument("--out", type=Path, default=Path("graph/results.json"))
    a = ap.parse_args()
    began = time.time()
    web = Web(Artists(a.work, a.tags))
    ears = Ears(web)
    cases, skipped = [], []
    for n, case in enumerate(web.playlists(a.playlists, random.Random(7)), 1):
        if time.time() - began > a.minutes * 60:
            print("Out of time, scoring what's done")
            break
        got = run_case(case, a.graph, web, ears)
        (skipped if isinstance(got, str) else cases).append(got)
        print(n, case["style"], got if isinstance(got, str) else (got["before"]["hits"], got["after"]["hits"], f"+{got['added']} from graph"), flush=True)
    if not cases:
        raise SystemExit("No playlist could be tested. Deezer may be unreachable.")
    print(f"{len(skipped)} playlists skipped:", {why: skipped.count(why) for why in set(skipped)})
    if len(skipped) > len(cases) / 4:
        raise SystemExit("Too many playlists were skipped to trust a score.")
    result = {"all": compare(cases)}
    for title, group in (("starting artist in graph", [c for c in cases if c["covered"]]),
                         # The live site also searches playlists here, so this group flatters the graph.
                         ("in graph, few leads without it", [c for c in cases if c["covered"] and c["leads"] < TOP]),
                         ("in graph, plenty of leads", [c for c in cases if c["covered"] and c["leads"] >= TOP])):
        if group:
            result[title] = compare(group)
    a.out.write_text(json.dumps({**result, "cases": cases}, indent=1))
    print(json.dumps(result, indent=1))
