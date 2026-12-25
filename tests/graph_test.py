"""Run python tests/graph_test.py. Builds a tiny invented music world in the real dump formats, then checks
the graph finds its scenes. It shows the code is right, not that real recommendations improve."""

import gzip
import io
import json
import random
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / "graph"))
import build  # noqa: E402
import evaluate  # noqa: E402

N = "\\N"
rng = random.Random(3)
SCENES, EACH = 8, 25
tables = {t: [] for t in [*build.INT_TABLES, *build.TEXT_TABLES]}
scene_of, names = {}, {}


def artist(i, name, begin=N):
    names[i] = name
    tables["artist"].append([i, f"gid-{i}", name, name, begin, *[N] * 14])
    tables["artist_credit_name"].append([i, 0, i, name, ""])


types = [(1, "artist", "artist", "member of band"), (2, "artist", "recording", "producer"), (3, "artist", "release", "producer"), (4, "artist", "artist", "parent")]
for i, a, b, name in types:
    tables["link_type"].append([i, N, 0, f"t{i}", a, b, name, *[N] * 8])
    tables["link"].append([i * 10, i, *[N] * 9])
artist(1, "Various Artists")
tables["label"] += [[999, "g", "Giant Records", *[N] * 13], [998, "g", "[no label]", *[N] * 13]]
rid, xml = 0, []


def release(who, label, styles):
    global rid
    rid += 1
    tables["release"].append([rid, f"r{rid}", "Title\\twith tab", who, 1, *[N] * 9])
    tables["recording"].append([rid, f"q{rid}", "Song", who, N, "", 0, N, "f"])
    if label:
        tables["release_label"].append([rid, rid, label, N, N])
    xml.append(f'<release id="{rid}"><artists><artist><id>{who + 5000}</id><name>x</name></artist></artists><styles>'
               + "".join(f"<style>{s}</style>" for s in styles) + "</styles><tracklist><track><artists><artist><id>5001</id></artist></artists></track></tracklist></release>\n")


for s in range(SCENES):
    for k in range(3):
        tables["label"].append([s * 10 + k + 1, "g", f"Label {s}{k}", *[N] * 13])
    makers = [9000 + s * 10 + k for k in range(3)]
    for m in makers:
        artist(m, f"Maker {m}")
    for k in range(EACH):
        a = 100 + s * 100 + k
        scene_of[a] = s
        artist(a, f"Act {s} {k}", 1990 + s)
        tables["l_artist_url"].append([a, 1, a, a, 0, N, 0, "", ""])
        tables["url"].append([a, "g", f"https://www.discogs.com/artist/{a + 5000}", 0, N])
        for _ in range(3):
            # Half of everything is on one giant label, which should tell us nothing.
            release(a, 999 if rng.random() < 0.5 else s * 10 + rng.randint(1, 3), [f"Style {s}", "R&amp;B" if s < 2 else "Rock"])
            tables["l_artist_recording"].append([rid, 20, rng.choice(makers), rid, 0, N, 0, "", ""])
tables["l_artist_artist"] += [[1, 10, 100, 101, 0, N, 0, "", ""], [2, 40, 100, 800, 0, N, 0, "", ""]]
tables["l_artist_release"].append([1, 30, 9000, 1, 0, N, 0, "", ""])
# Two equally active artists share a name; one name has accents.
for i in (700_1, 700_2):
    artist(i, "Twin")
    release(i, 1, ["Style 0"])
artist(7003, "Beyoncé Ünder")
release(7003, 1, ["Style 0"])
tables["l_artist_url"].append([7003, 1, 7003, 7003, 0, N, 0, "", ""])
tables["url"].append([7003, "g", "https://www.discogs.com/artist/12003", 0, N])

with tempfile.TemporaryDirectory() as tmp:
    tmp = Path(tmp)
    with tarfile.open(tmp / "mb.tar.bz2", "w:bz2") as tar:
        for t in sorted(tables):
            body = "".join("\t".join(map(str, r)) + "\n" for r in tables[t]).encode()
            info = tarfile.TarInfo(f"mbdump/{t}")
            info.size = len(body)
            tar.addfile(info, io.BytesIO(body))
    (tmp / "releases.xml.gz").write_bytes(gzip.compress(("<releases>\n" + "".join(xml) + "</releases>").encode()))
    run = lambda *a: subprocess.run([sys.executable, str(root / "graph/build.py"), *map(str, a), "--work", tmp / "work"], check=True)
    run("extract", "--mbdump", tmp / "mb.tar.bz2", "--discogs", tmp / "releases.xml.gz")
    kg = tmp / "kg"
    run("build", "--out", kg)
    data = {}
    for n in range(build.SHARDS):
        shard = json.loads((kg / f"{n}.json").read_text())
        assert all(build.shard_of(k) == n for k in shard)
        data.update(shard)
    by_name = {n: i for i, n in names.items()}

    good = total = 0
    for a, s in scene_of.items():
        for row in data[build.primary(names[a])]["r"][:10]:
            other = by_name[row[0]]
            if other in scene_of:
                total += 1
                good += scene_of[other] == s
    assert total > 1500 and good / total > 0.95, (good, total)
    print(f"{good / total:.0%} of top links stay inside the right scene, with half of all releases on one giant label")
    assert "twin" not in data and "various artists" not in data
    assert "beyonce under" in data
    assert "maker 9000" not in data  # producers with no music of their own connect artists but are never recommended
    act = data["act 0 0"]
    assert act["id"] == "gid-100" and act["b"] == 1990 and "R&B" in act["s"]
    first = {r[0]: r for r in act["r"]}
    assert first["Act 0 1"][4] == "direct", first["Act 0 1"]  # bandmates
    assert not any(r[0].startswith("Act 7") for r in act["r"][:10])  # a parent isn't a musical link
    index = json.loads((kg / "index.json").read_text())
    assert index["genres"]["style 0"]["r b"] > 0.3

    # A graph grown from one artist stays near them, and building twice gives the same files.
    (tmp / "seeds").write_text("# start\nAct 3 0\nNobody Real\n")
    run("build", "--out", tmp / "small", "--seeds", tmp / "seeds", "--max-artists", 20)
    small = {k for p in (tmp / "small").glob("[0-9]*.json") for k in json.loads(p.read_text())}
    assert len(small) == 20 and sum(k.startswith("act 3") for k in small) >= 18, small
    run("build", "--out", tmp / "again")
    assert all((kg / p.name).read_bytes() == p.read_bytes() for p in (tmp / "again").glob("*.json"))

    # Without Discogs there are no styles, but the other links still work.
    (tmp / "work/styles.json").rename(tmp / "styles.json")
    run("build", "--out", tmp / "plain")
    plain = {k: v for p in (tmp / "plain").glob("[0-9]*.json") for k, v in json.loads(p.read_text()).items()}
    assert plain["act 0 0"]["s"] == [] and plain["act 0 0"]["r"][0][2] is None
    assert json.loads((tmp / "plain/index.json").read_text())["genres"] == {}
    inside = [scene_of.get(by_name[r[0]]) == 0 for r in plain["act 0 0"]["r"][:10] if by_name[r[0]] in scene_of]
    assert sum(inside) / len(inside) > 0.9, inside

    # The site reads the same files the same way.
    subprocess.run(["node", str(root / "tests/graph.cjs"), str(kg)], check=True)

    # The hidden-song test, with invented playlists and sounds. Hidden artists 20-24 are only reachable through the graph.
    sound = {k: [1, 0.2 * scene_of.get(by_name.get(k), 9)] for k in names.values()}
    links = evaluate.related(kg, "Act 0 0")
    assert links["act 0 1"][1] >= evaluate.GRAPH_CLEAR

    class FakeWeb:
        def listeners(self, name): return {}
        def artist(self, name): return None, {}
        def fresh(self, track): return {**track, "preview": "new"}
        def songs(self, name): return [{"id": name, "artist": {"name": name}}]
        def deezer(self, path, **q): return [{"name": f"Act {s} {k}"} for s in range(1, 8) for k in range(3)][:20]

    def ears(t):
        if t["id"] == 0 and t.get("preview") != "new":
            return None  # an expired link
        v = build.np.array(sound[t["artist"]["name"]], float)
        return v / build.np.linalg.norm(v)

    case = {"style": "x", "id": 1, "seed": {"id": 0, "artist": {"id": 1, "name": "Act 0 0"}}, "hidden": [f"act 0 {k}" for k in range(1, EACH)]}
    got = evaluate.run_case(case, kg, FakeWeb(), ears)
    assert got["before"]["hits"] == 0 and got["after"]["hits"] >= 4, got
    assert evaluate.compare([got] * 5)["verdict"] == "better"
    near = {"neo soul": {"contemporary r b": 0.5}}
    assert evaluate.genre_match({"neo soul": 1}, {"contemporary r&b": 1}) == 0
    assert abs(evaluate.genre_match({"neo soul": 1}, {"contemporary r&b": 1}, near) - 0.3) < 1e-9
    with tarfile.open(tmp / "tags.tar.bz2", "w:bz2") as tar:
        for t, body in (("artist_tag", b"100\t1\t4\tx\n100\t2\t2\tx\n100\t3\t9\tx\n"), ("tag", b"1\tNeo Soul\t1\n2\trock\t1\n3\tseen live\t1\n")):
            info = tarfile.TarInfo(f"mbdump/{t}")
            info.size = len(body)
            tar.addfile(info, io.BytesIO(body))
    assert evaluate.Artists(tmp / "work", tmp / "tags.tar.bz2")("Act 0 0") == ("gid-100", {"neo soul": 1, "rock": 0.5})
    same = {**got, "after": got["before"]}
    assert evaluate.compare([same] * 5)["verdict"] == "no clear difference"
print("Graph tests passed")
