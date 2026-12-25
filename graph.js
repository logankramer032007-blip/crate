// Crate's knowledge graph: who shares bandmates, producers, labels and styles. Built ahead of time by
// graph/build.py into small files, so a lookup downloads one file instead of asking several services.
// Everything here fails quietly: with no graph files, or for an artist it doesn't know, Crate works as before.
"use strict";
(() => {
  const SHARDS = 256;
  // Must match shard_of() in graph/build.py.
  function shardOf(key) {
    let h = 2166136261;
    for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619) >>> 0;
    return h % SHARDS;
  }
  let base = "kg/", index = null, genres = {};
  const files = new Map();
  // A missing file is remembered; a dropped connection isn't, so the next search can try again.
  function load(name) {
    if (!files.has(name)) {
      const limit = new AbortController(), timer = setTimeout(() => limit.abort(), 8000);
      const got = fetch(base + name + ".json", { signal: limit.signal })
        .then(r => r.ok ? r.json() : r.status === 404 ? {} : Promise.reject(Error("graph " + r.status)))
        .catch(() => { files.delete(name); return {}; })
        .finally(() => clearTimeout(timer));
      files.set(name, got);
    }
    return files.get(name);
  }
  async function ready() {
    if (!index) {
      const found = await load("index");
      if (found.v !== 1) return false; // no graph, or a newer layout this code can't read
      index = found; genres = found.genres || {};
    }
    return true;
  }
  async function artist(key) {
    if (!key || !(await ready())) return null;
    const shard = await load(String(shardOf(key)));
    return Object.hasOwn(shard, key) ? shard[key] : null;
  }
  // Artists linked to these seeds: Map of key -> {name, strength 0-1, style 0-1 or null, begin, seed, kind, via}.
  // Being near several seeds beats being near one; the reason kept is the strongest single link.
  async function related(seeds, keyOf) {
    const links = new Map(), own = new Set(seeds.map(keyOf));
    const found = await Promise.all(seeds.map(name => artist(keyOf(name))));
    found.forEach((a, n) => {
      for (const [name, score, style, begin, kind, via] of a?.r || []) {
        const key = keyOf(name);
        if (!key || own.has(key)) continue;
        const x = links.get(key) || { name, strength: 0, style: null, begin, best: 0 };
        x.strength += score / seeds.length;
        if (style != null) x.style = Math.max(x.style ?? 0, style);
        if (score > x.best) Object.assign(x, { best: score, seed: seeds[n], kind, via });
        links.set(key, x);
      }
    });
    return links;
  }
  // How close two genre names are, 0 to 1, from artists filed under both.
  const nearGenre = (a, b) => (Object.hasOwn(genres, a) && genres[a][b]) || (Object.hasOwn(genres, b) && genres[b][a]) || 0;
  // A full sentence for Discover, or a fragment to join onto a playlist's line.
  const reason = (x, sentence = true) => {
    if (!x) return "";
    const by = x.kind === "person" ? `${x.via} links them to ${x.seed}` : "";
    const why = x.kind === "direct" ? `has worked with ${x.seed}` : x.kind === "label" ? `on ${x.via}, like ${x.seed}` :
      x.kind === "style" ? `shares ${x.seed}'s ${x.via} side` : `moves in the same circles as ${x.seed}`;
    return by ? by + (sentence ? "." : "") : sentence ? why[0].toUpperCase() + why.slice(1) + "." : why;
  };
  globalThis.CrateGraph = { related, artist, ready, nearGenre, reason, shardOf,
    reset(path = "kg/") { base = path; index = null; genres = {}; files.clear(); } };
})();
