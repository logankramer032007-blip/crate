"""Build Crate's music knowledge graph from open data and save it as small files for the site.

  python graph/build.py extract --mbdump mbdump.tar.bz2 --discogs releases.xml.gz --work work/
  python graph/build.py build --work work/ --out kg/ --seeds graph/seeds.txt --max-artists 20000

Sources: MusicBrainz core data (CC0) and the Discogs monthly dump (CC0). MusicBrainz genres and tags are
licensed for non-commercial use only, so this script never reads them. Inputs may be "-" for stdin.

The graph holds artists, labels, producers and styles. The more artists something touches, the less a shared
link through it counts, so one giant label can't make everybody look related.
"""
import argparse
import gzip
import json
import math
import re
import sys
import tarfile
import unicodedata
from collections import defaultdict
from pathlib import Path

import numpy as np
import scipy.sparse as sp
from scipy.sparse.linalg import svds

SHARDS = 256
NEIGHBOURS = 40
DIMS = 64

# How much each kind of link counts before popularity is discounted. Starting guesses: tune with evaluate.py.
WEIGHT = {"member": 3.0, "collab": 2.0, "producer": 1.5, "label": 1.0, "style": 1.0}
# MusicBrainz artist-artist relationships worth following. Family ties and tributes aren't musical closeness.
ARTIST_LINKS = {
    "member of band": "member", "subgroup": "member", "is person": "member", "artist rename": "member",
    "founder": "member", "collaboration": "collab", "supporting musician": "collab",
    "vocal supporting musician": "collab", "instrumental supporting musician": "collab",
}
PRODUCER_LINKS = {"producer", "co-producer", "remixer"}


# --- These three must match norm() and primaryArtist() in app.js and shardOf() in graph.js ---
def norm(s):
    s = unicodedata.normalize("NFKD", (s or "").lower())
    s = re.sub("[\u0300-\u036f]", "", s)
    return re.sub(r"[^a-z0-9]+", " ", s).strip()


def primary(name):
    return norm(re.split(r",|&| feat\.?| ft\.?| x | with ", name or "", flags=re.I)[0].strip())


def shard_of(key):
    h = 2166136261
    for c in key:
        h = ((h ^ ord(c)) * 16777619) & 0xFFFFFFFF
    return h % SHARDS


# --- Extract: stream the dumps and keep only the few columns the graph needs ---
INT_TABLES = {
    "artist_credit_name": (0, 2),      # credit, artist
    "l_artist_artist": (1, 2, 3),      # link, artist, artist
    "l_artist_recording": (1, 2, 3),   # link, artist, recording
    "l_artist_release": (1, 2, 3),     # link, artist, release
    "l_artist_url": (2, 3),            # artist, url
    "link": (0, 1),                    # link, type
    "recording": (0, 3),               # recording, credit
    "release": (0, 3),                 # release, credit
    "release_label": (1, 2),           # release, label
}
TEXT_TABLES = {"artist", "label", "link_type", "url"}


def rows(f):
    for line in f:
        yield line.rstrip(b"\n").split(b"\t")


def text(b):
    if b == b"\\N":
        return ""
    s = b.decode("utf-8", "replace")
    return s if "\\" not in s else re.sub(r"\\(.)", lambda m: {"t": "\t", "n": "\n", "r": "\r"}.get(m[1], m[1]), s)


def ints(f, cols):
    """The chosen integer columns as one array. NULL becomes 0. Batched to stay small in memory."""
    parts, buf = [], []
    for r in rows(f):
        buf.append([0 if r[c] == b"\\N" else int(r[c]) for c in cols])
        if len(buf) >= 1_000_000:
            parts.append(np.array(buf, np.int32))
            buf = []
    parts.append(np.array(buf, np.int32).reshape(-1, len(cols)))
    return np.concatenate(parts)


def extract_mb(src, work):
    seen = set()
    stream = sys.stdin.buffer if src == "-" else open(src, "rb")
    with tarfile.open(fileobj=stream, mode="r|" if src == "-" else "r|*") as tar:
        for m in tar:
            t = m.name.rsplit("/", 1)[-1]
            if t not in INT_TABLES and t not in TEXT_TABLES:
                continue
            f = tar.extractfile(m)
            seen.add(t)
            if t in INT_TABLES:
                np.save(work / f"{t}.npy", ints(f, INT_TABLES[t]))
            elif t == "artist":
                with open(work / "artist.tsv", "w") as out:
                    for r in rows(f):
                        begin = "" if r[4] == b"\\N" else r[4].decode()
                        print(r[0].decode(), r[1].decode(), re.sub(r"\s", " ", text(r[2])), begin, sep="\t", file=out)
            elif t == "label":
                (work / "label.json").write_text(json.dumps({int(r[0]): text(r[2]) for r in rows(f)}))
            elif t == "link_type":
                (work / "link_type.json").write_text(json.dumps({int(r[0]): [text(x) for x in r[4:7]] for r in rows(f)}))
            else:
                hits = ((int(r[0]), re.search(rb"discogs\.com/(?:[a-z]+/)?artist/(\d+)", r[2])) for r in rows(f))
                np.save(work / "url.npy", np.array([(u, int(x[1])) for u, x in hits if x], np.int64).reshape(-1, 2))
            print("read", t, flush=True)
    missing = (set(INT_TABLES) | TEXT_TABLES) - seen
    if missing:
        sys.exit(f"The MusicBrainz dump is missing {sorted(missing)}. Its format may have changed.")


def discogs_releases(f):
    """Each <release> element as bytes, without holding the file in memory."""
    tail = b""
    while chunk := f.read(1 << 22):
        *whole, tail = (tail + chunk).split(b"</release>")
        yield from whole


def extract_discogs(src, work):
    raw = sys.stdin.buffer if src == "-" else open(src, "rb")
    f = gzip.open(raw) if src == "-" or src.endswith(".gz") else raw
    counts, n = defaultdict(lambda: defaultdict(int)), 0
    for r in discogs_releases(f):
        n += 1
        styles = [s.decode().replace("&amp;", "&") for s in re.findall(rb"<style>([^<]+)</style>", r)]
        # The first <artists> block is the release's own artists; later ones belong to tracks.
        head = re.search(rb"<artists>(.*?)</artists>", r, re.S)
        if not styles or not head:
            continue
        for a in set(re.findall(rb"<artist>\s*<id>(\d+)</id>", head[1])):
            if a not in (b"194", b"355", b"118760"):  # Various, Unknown Artist, No Artist
                for s in styles:
                    counts[int(a)][s] += 1
    if not counts:
        sys.exit("No artists or styles found in the Discogs dump. Its format may have changed.")
    (work / "styles.json").write_text(json.dumps(counts))
    print(f"read {n:,} Discogs releases, {len(counts):,} artists with styles")


# --- Build ---
def by_id(pairs):
    """Lookup array: index = first column, value = second."""
    out = np.zeros(int(pairs[:, 0].max(initial=0)) + 1, np.int64)
    out[pairs[:, 0]] = pairs[:, 1]
    return out


def pick(table, idx):
    """table[idx], with 0 for ids that aren't there."""
    out = np.zeros(len(idx), np.int64)
    ok = idx < len(table)
    out[ok] = table[idx[ok]]
    return out


def load(work):
    """Names, plus every link as {(kind, node, artist): weight}."""
    npy = lambda t: np.load(work / f"{t}.npy")
    names, gid, begin = {}, {}, {}
    for line in open(work / "artist.tsv"):
        i, g, n, b = line.rstrip("\n").split("\t")
        if n.startswith("[") or n == "Various Artists" or not primary(n):
            continue
        names[int(i)], gid[int(i)] = n, g
        if b:
            begin[int(i)] = int(b)
    labels = {int(k): v for k, v in json.loads((work / "label.json").read_text()).items()}
    types = {int(k): v for k, v in json.loads((work / "link_type.json").read_text()).items()}
    link = by_id(npy("link"))
    links = defaultdict(float)

    def types_of(e0, e1, wanted):
        found = {k: v[2] for k, v in types.items() if v[0] == e0 and v[1] == e1 and v[2] in wanted}
        if not found:
            sys.exit(f"No usable {e0}-{e1} relationship types. Their names may have changed.")
        return found

    credit = npy("artist_credit_name")
    credit = credit[np.argsort(credit[:, 0], kind="stable")]

    def artists_on(credits):
        """One row per credited artist: the position in `credits`, and the artist."""
        lo, hi = np.searchsorted(credit[:, 0], credits), np.searchsorted(credit[:, 0], credits, "right")
        n = hi - lo
        inner = np.arange(n.sum()) - np.repeat(np.cumsum(n) - n, n)
        return np.repeat(np.arange(len(credits)), n), credit[np.repeat(lo, n) + inner, 1]

    def add(kind, nodes, artists):
        """Repeats count, but the tenth shared record matters far less than the first."""
        pairs, c = np.unique(np.stack([nodes, artists], 1), axis=0, return_counts=True)
        for (node, a), k in zip(pairs.tolist(), c.tolist()):
            if a in names and node:
                links[kind, node, a] += 1 + math.log(k)

    # Band members, side projects and collaborations.
    wanted = types_of("artist", "artist", ARTIST_LINKS)
    t = npy("l_artist_artist")
    for kind, a, b in zip(pick(link, t[:, 0]).tolist(), t[:, 1].tolist(), t[:, 2].tolist()):
        if kind in wanted and a in names and b in names and a != b:
            links[ARTIST_LINKS[wanted[kind]], a, b] += 1
    # Artists credited together, like features.
    ids, start, n = np.unique(credit[:, 0], return_index=True, return_counts=True)
    for lo, k in zip(start[(n > 1) & (n <= 4)].tolist(), n[(n > 1) & (n <= 4)].tolist()):
        who = [a for a in credit[lo:lo + k, 1].tolist() if a in names]
        for i, a in enumerate(who):
            for b in who[i + 1:]:
                if a != b:
                    links["collab", a, b] += 0.5
    # Producers, through what they produced.
    releases = npy("release")
    for table, target, kind in (("l_artist_recording", npy("recording"), "recording"), ("l_artist_release", releases, "release")):
        t = npy(table)
        t = t[np.isin(pick(link, t[:, 0]), list(types_of("artist", kind, PRODUCER_LINKS)))]
        at, who = artists_on(pick(by_id(target), t[:, 2]))
        maker = t[at, 1]
        known = (maker != who) & np.isin(maker, list(names))
        add("producer", maker[known], who[known])
    # Labels.
    t = npy("release_label")
    t = t[np.isin(t[:, 1], [k for k, v in labels.items() if v and not v.startswith("[")])]
    at, who = artists_on(pick(by_id(releases), t[:, 0]))
    add("label", t[at, 1], who)
    output = np.bincount(artists_on(releases[:, 1])[1], minlength=1)

    # Styles, joined through the Discogs page MusicBrainz editors linked (never by name).
    styles = {}
    if (work / "styles.json").exists():
        discogs = {int(k): v for k, v in json.loads((work / "styles.json").read_text()).items()}
        page = dict(npy("url").tolist())
        for a, u in npy("l_artist_url").tolist():
            if a in names and page.get(u) in discogs:
                mine = styles.setdefault(a, defaultdict(int))
                for k, v in discogs[page[u]].items():
                    mine[k] += v
    return names, gid, begin, labels, links, styles, output


def pick_names(names, output):
    """The site only knows an artist's name. Where several share one, use the clear favourite, else nobody:
    a missing artist is harmless, a mixed-up one gives bad recommendations."""
    same = defaultdict(list)
    for a, n in names.items():
        same[primary(n)].append((int(output[a]) if a < len(output) else 0, a))
    keep, unclear = {}, 0
    for key, c in same.items():
        c.sort(reverse=True)
        if not c[0][0]:
            continue  # no music of their own, like most band members: they still connect others
        if len(c) == 1 or c[0][0] >= 4 * max(1, c[1][0]):
            keep[c[0][1]] = key
        else:
            unclear += 1
    return keep, unclear


def matrix(links, styles):
    """A symmetric weighted graph over artists, labels and styles."""
    index, nodes, r, c, w = {}, [], [], [], []

    def add(node, artist, weight):
        for n, side in ((node, r), (("artist", artist), c)):
            if n not in index:
                index[n] = len(nodes)
                nodes.append(n)
            side.append(index[n])
        w.append(weight)

    for (kind, node, a), x in links.items():
        add(("label" if kind == "label" else "artist", node), a, WEIGHT[kind] * x)
    for a, s in styles.items():
        total = sum(s.values())
        for name, k in s.items():
            add(("style", name), a, WEIGHT["style"] * 3 * k / total)
    A = sp.csr_matrix((np.array(w, np.float32), (r, c)), shape=(len(nodes),) * 2)
    return (A + A.T).tocsr(), nodes, index


def crop(S, nodes, index, keep, seeds, limit):
    """The artists closest to the seeds, by a random walk that keeps restarting there."""
    by_key = {k: a for a, k in keep.items()}
    hit = [s for s in seeds if ("artist", by_key.get(primary(s))) in index]
    usable = np.array([kind == "artist" and i in keep for kind, i in nodes])
    start = np.zeros(S.shape[0])
    if seeds:
        print(f"{len(hit)} of {len(seeds)} starting artists found. Missing: {', '.join(s for s in seeds if s not in hit) or 'none'}")
        if not hit:
            sys.exit("None of the starting artists are in the graph.")
        for s in hit:
            start[index["artist", by_key[primary(s)]]] = 1 / len(hit)
    else:
        start[usable] = 1 / usable.sum()
    degree = np.maximum(np.asarray(S.sum(0)).ravel(), 1e-9)
    P = S @ sp.diags(1 / degree)
    x = start
    for _ in range(25):
        x = 0.8 * (P @ x) + 0.2 * start
    x = x / np.sqrt(degree)  # otherwise big names crowd out a scene's own small artists
    x[~usable] = 0
    best = np.argsort(-x, kind="stable")[:limit]
    return best[x[best] > 0]


def unit_rows(M):
    if sp.issparse(M):
        n = np.sqrt(np.asarray(M.multiply(M).sum(1)).ravel())
        return (sp.diags(1 / np.maximum(n, 1e-9)) @ M).tocsr()
    return M / np.maximum(np.linalg.norm(M, axis=1, keepdims=True), 1e-9)


def embed(S, dims):
    """Numbers per node, so nodes that a random walk visits together end up close. This factorises the one to
    three step walk directly: the same idea as node2vec, but quick and identical on every run."""
    h = sp.diags(1 / np.sqrt(np.maximum(np.asarray(S.sum(1)).ravel(), 1e-9)))
    N = (h @ S @ h).tocsr().astype(np.float64)
    u, s, vt = svds(N, k=min(dims, N.shape[0] - 2), v0=np.ones(N.shape[0]))
    value = s * np.sign((u * vt.T).sum(0))
    walk = np.maximum((value + value**2 + value**3) / 3, 0)
    return unit_rows((u * np.sqrt(walk)).astype(np.float32))


def related_styles(styles, limit=8):
    """Which styles the same artists get filed under: how Crate knows neo soul sits near contemporary R&B."""
    index, r, c = {}, [], []
    for n, s in enumerate(styles.values()):
        for k in sorted({norm(k) for k in s} - {""}):
            r.append(n)
            c.append(index.setdefault(k, len(index)))
    if not index:
        return {}
    B = sp.csr_matrix((np.ones(len(r), np.float32), (r, c)), shape=(len(styles), len(index)))
    n = np.asarray(B.sum(0)).ravel()
    both = np.asarray((B.T @ B).todense())
    sim = both / np.sqrt(np.outer(n, n))
    np.fill_diagonal(sim, 0)
    sim[both < 3] = 0  # two artists sharing a pair of styles is a coincidence, not a pattern
    keys = list(index)
    out = {k: {keys[j]: round(float(sim[i, j]), 2) for j in np.argsort(-sim[i], kind="stable")[:limit] if sim[i, j] >= 0.1}
           for i, k in enumerate(keys)}
    return {k: v for k, v in out.items() if v}


def build(work, out, seeds, limit):
    names, gid, begin, labels, links, styles, output = load(work)
    keep, unclear = pick_names(names, output)
    S, nodes, index = matrix(links, styles)
    print(f"Full graph: {len(nodes):,} nodes, {S.nnz // 2:,} links. {unclear:,} ambiguous names left out.")
    chosen = crop(S, nodes, index, keep, seeds, limit)

    # Keep the chosen artists and everything they directly touch, so indirect routes survive the crop.
    near = np.unique(np.concatenate([chosen, S[chosen].indices]))
    G = S[near][:, near].tocsr()
    at = np.searchsorted(near, chosen)
    X = embed(G, DIMS)[at]

    # Direct evidence: what two artists share, discounted by how many others share it too.
    idf = np.log(1 + len(chosen) / np.maximum(np.diff(G.indptr), 1)).astype(np.float32)
    itself = sp.identity(G.shape[0], format="csr", dtype=np.float32) * 3
    T = unit_rows((G + itself)[at] @ sp.diags(idf))
    is_style = np.array([nodes[n][0] == "style" for n in near])
    Y = (G[at] @ sp.diags(idf * is_style)).tocsr()
    Y.eliminate_zeros()
    styled = np.diff(Y.indptr) > 0
    Y = unit_rows(Y)

    ids = [nodes[n][1] for n in chosen]
    title = lambda n: names.get(n[1], "") if n[0] == "artist" else labels.get(n[1], "") if n[0] == "label" else n[1]
    # A producer or bandmate who links two artists is a person worth naming as such.
    evidence = lambda i: (T.indices[T.indptr[i]:T.indptr[i + 1]].tolist(), T.data[T.indptr[i]:T.indptr[i + 1]].tolist())

    def reason(i, j, mine):
        shared = [(mine[c] * w, c) for c, w in zip(*evidence(j)) if c in mine]
        if not shared:
            return "", ""
        c = max(shared)[1]
        if c in (at[i], at[j]):
            return "direct", ""  # one is a member of, or worked with, the other
        node = nodes[near[c]]
        return ("person" if node[0] == "artist" else node[0]), title(node)

    shards = defaultdict(dict)
    for lo in range(0, len(ids), 512):
        hi = min(lo + 512, len(ids))
        direct = np.asarray((T[lo:hi] @ T.T).todense())
        walk = np.maximum(X[lo:hi] @ X.T, 0)
        style = np.asarray((Y[lo:hi] @ Y.T).todense())
        score = 0.5 * np.sqrt(direct) + 0.5 * walk
        for i in range(lo, hi):
            row = score[i - lo]
            row[i] = -1
            mine = dict(zip(*evidence(i)))
            found = []
            for j in np.argsort(-row, kind="stable")[:NEIGHBOURS].tolist():
                if row[j] < 0.15:
                    break
                sim = round(float(style[i - lo, j]), 2) if styled[i] and styled[j] else None
                found.append([names[ids[j]], round(float(min(1, row[j])), 2), sim, begin.get(ids[j]), *reason(i, j, mine)])
            key, s = keep[ids[i]], styles.get(ids[i], {})
            shards[shard_of(key)][key] = {"id": gid[ids[i]], "b": begin.get(ids[i]),
                                          "s": sorted(s, key=lambda k: (-s[k], k))[:6], "r": found}

    out.mkdir(parents=True, exist_ok=True)
    for old in out.glob("*.json"):
        old.unlink()
    dump = lambda name, x: (out / name).write_text(json.dumps(x, ensure_ascii=False, separators=(",", ":")))
    for n in range(SHARDS):
        dump(f"{n}.json", shards.get(n, {}))
    dump("index.json", {"v": 1, "artists": len(ids), "genres": related_styles(styles),
                        "sources": "MusicBrainz core data" + (" and Discogs data dumps, both CC0" if styles else ", CC0")})
    size = sum(p.stat().st_size for p in out.glob("*.json"))
    print(f"Saved {len(ids):,} artists in {size / 1e6:.1f} MB, about {size / SHARDS / 1000:.0f} KB per lookup.")


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("step", choices=["extract", "build"])
    ap.add_argument("--mbdump")
    ap.add_argument("--discogs")
    ap.add_argument("--work", type=Path, required=True)
    ap.add_argument("--out", type=Path, default=Path("kg"))
    ap.add_argument("--seeds", type=Path)
    ap.add_argument("--max-artists", type=int, default=20000)
    a = ap.parse_args()
    a.work.mkdir(parents=True, exist_ok=True)
    if a.step == "extract":
        if a.mbdump:
            extract_mb(a.mbdump, a.work)
        if a.discogs:
            extract_discogs(a.discogs, a.work)
    else:
        lines = a.seeds.read_text().splitlines() if a.seeds else []
        build(a.work, a.out, [s.strip() for s in lines if s.strip() and not s.startswith("#")], a.max_artists)
