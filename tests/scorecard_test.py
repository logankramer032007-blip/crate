"""Run python tests/scorecard_test.py. Drives the real site through the scorecard with an invented internet."""

import asyncio
import json
import random
import re
import shutil
import sys
import tempfile
import urllib.parse
from pathlib import Path

import numpy as np
from playwright.async_api import async_playwright

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / "scorecard"))
import run  # noqa: E402

# Eight scenes of 25 artists. Artists in a scene sound alike and share a genre.
SCENES, EACH = 8, 25
NAMES = [f"Act {chr(65 + s)}{k}" for s in range(SCENES) for k in range(EACH)]
GENRES = ["neo soul", "emo", "house", "jazz", "metal", "folk", "synthpop", "shoegaze"]
rng = np.random.default_rng(5)
CENTER = rng.normal(size=(SCENES, 512))
ANSWERS = "777"


def song(i, n=0):
    return {"id": i * 10 + n, "title": f"Song {n} of {i}", "preview": "https://cdn.example/x.mp3", "artist": {"id": i, "name": NAMES[i]}, "album": {"title": "LP"}}


class FakeNet(run.Net):
    asked = []

    def fetch(self, url):
        self.asked.append(url)
        u = urllib.parse.urlsplit(url)
        q = {k: v[0] for k, v in urllib.parse.parse_qs(u.query).items()}
        data = lambda x: json.dumps({"data": x}).encode()
        artist = lambda i: {"id": i, "name": NAMES[i], "nb_fan": 1000 * (i + 1)}
        if u.netloc == "api.deezer.com":
            if m := re.match(r"/artist/(\d+)/related", u.path):
                i = int(m[1])
                near = [j for j in range(i // EACH * EACH, i // EACH * EACH + 12)]
                return data([artist(j) for j in near + [(i + 40 * k) % len(NAMES) for k in range(1, 5)] if j != i])
            if m := re.match(r"/artist/(\d+)/top", u.path):
                return data([song(int(m[1]), n) for n in range(4)])
            if u.path == "/search/artist":
                return data([artist(i) for i, n in enumerate(NAMES) if n == q["q"]])
            if u.path == "/search/playlist":
                return data([{"id": int(ANSWERS)}, {"id": 5}])
            if m := re.match(r"/playlist/(\d+)", u.path):
                assert m[1] != ANSWERS, "the search opened a test playlist"
                return data([song(i) for i in range(12, 40)])
            return data([])
        if "musicbrainz" in u.netloc:
            hit = [i for i, n in enumerate(NAMES) if n in q.get("query", "")]
            tags = lambda i: [{"name": GENRES[i // EACH], "count": 5}]
            if u.path.startswith("/ws/2/artist/m"):
                return json.dumps({"genres": tags(int(u.path.rsplit("m", 1)[1]))}).encode()
            return json.dumps({"artists": [{"id": f"m{i}", "name": NAMES[i], "score": 100, "tags": tags(i), "life-span": {"begin": "2005"}} for i in hit[-1:]]}).encode()
        return b"[]" if "listenbrainz" in u.netloc else b"{}"


class FakeEars(run.Ears):
    def load(self): pass

    async def song(self, key):
        n = int(key.removeprefix("dz:"))
        v = CENTER[n // 10 // EACH] + np.random.default_rng(n).normal(size=512) * 1.3
        return (v / np.linalg.norm(v)).astype(np.float32)

    async def text(self, texts):
        out = []
        for t in texts:
            v = np.random.default_rng(sum(map(ord, t))).normal(size=512)
            out.append((v / np.linalg.norm(v)).astype(np.float32))
        return out


async def main():
    run.PACE = dict.fromkeys(run.PACE, 0)
    with tempfile.TemporaryDirectory() as tmp:
        async with async_playwright() as pw:
            browser = await pw.chromium.launch(executable_path=shutil.which("chromium") or None)
            store = run.Store(Path(tmp) / "s.db")
            net = FakeNet(store)
            ears = FakeEars(store, net)
            crate = lambda tweak="": run.Crate(browser, net, ears, root, tweak, [ANSWERS])
            first = await crate().search([song(3)])
            assert "error" not in first and "page_errors" not in first, first.get("error") or first["page_errors"]
            assert len(first["picks"]) == 15 and len({p["key"] for p in first["picks"]}) == 15
            assert all(p["key"] != "act a3" for p in first["picks"])  # never the starting artist
            same = sum(p["key"].startswith("act a") for p in first["picks"])
            assert same >= 12, f"only {same} picks from the right scene"
            assert any("/playlist/5/" in u for u in net.asked)

            # The same search again asks the internet nothing and gives the same list.
            net.asked.clear()
            again = await crate().search([song(3)])
            assert again["picks"] == first["picks"] and not net.asked, net.asked[:3]

            # Every tweak runs, changes the site as intended, and leaves later searches alone.
            hidden = [f"act a{k}" for k in range(25)]
            runs = {"today": {3: run.grade(first, hidden)}}
            for f in sorted((root / "scorecard/tweaks").glob("*.js")):
                got = await crate(f.stem).search([song(3)])
                assert "error" not in got and "page_errors" not in got and len(got["picks"]) == 15, (f.stem, got.get("error"), got.get("page_errors"))
                runs[f.stem] = {3: run.grade(got, hidden)}
            assert (await crate().search([song(3)]))["picks"] == first["picks"]
            runs["backwards"] = {3: {**runs["today"][3], "matches": 0}}

            g = runs["today"][3]
            assert g["matches"] == same and g["found"] >= g["matches"], g
            assert 0 < g["variety"] < 1.2 and g["small"] > 0.5, g
            s = run.summarize(runs)
            assert s["versions"]["backwards"]["versus"]["verdict"] == "worse"
            assert "| today |" in run.table(s, "Test")

            # The taste test shows only disagreements, and never says which side is which.
            sides = {"A": {30: first}, "B": {30: {**first, "picks": [{**p, "key": p["key"] + "x"} if i < 4 else p for i, p in enumerate(first["picks"])]}}}
            test, = run.pair_up([{"id": 30, "title": "T", "artist": {"name": "N"}}], sides, random.Random(1))
            assert [len(x) for x in test["lists"]] == [4, 4]
            assert run.gap([1, 2, 3], [1, 2, 3])["verdict"] == "no clear difference"
            await browser.close()
    print("Scorecard tests passed")

asyncio.run(main())
