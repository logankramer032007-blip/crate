// Looking songs and artists up on Apple, Deezer, Audius and MusicBrainz.
"use strict";

/* ---------- Apple's public search (JSONP works from any website) ---------- */
let cb = 0;
function jsonp(url) {
  return new Promise((resolve, reject) => {
    const name = `__crate_cb${cb++}`;
    const s = document.createElement("script");
    const timer = setTimeout(() => { cleanup(); reject(new Error("Apple search timed out")); }, 15000);
    function cleanup() { clearTimeout(timer); delete window[name]; s.remove(); }
    window[name] = (data) => { cleanup(); resolve(data); };
    s.onerror = () => { cleanup(); reject(new Error("Apple search is unreachable")); };
    s.src = `${url}&callback=${name}`;
    document.head.append(s);
  });
}
// One shape for songs from any catalog.
const fromApple = (r) => ({
  id: `am:${r.trackId}`, source: "apple", title: r.trackName, artist: r.artistName, album: r.collectionName || "",
  artwork: (r.artworkUrl100 || "").replace("100x100", "200x200"), previewUrl: r.previewUrl || "", appleUrl: r.trackViewUrl || "",
});
const fromDeezer = (t) => ({
  id: `dz:${t.id}`, source: "deezer", title: t.title, artist: t.artist?.name || "", album: t.album?.title || "",
  artwork: t.album?.cover_medium || "", previewUrl: t.preview || "", appleUrl: "",
});
// The main artist of "A feat. B", "A & B", "A, B", "A x B" or "A with B".
const artistHead = (name) => String(name || "").split(/,|&| feat\.?| ft\.?| x | with /i)[0].trim();
const primaryArtist = (name) => norm(artistHead(name));
const songKey = (c) => norm(c.title.replace(/\(.*?\)|\[.*?\]/g, "")) + "|" + primaryArtist(c.artist);
const appleSongs = (term, limit) =>
  jsonp(`https://itunes.apple.com/search?entity=song&limit=${limit}&term=${encodeURIComponent(term)}`)
    .then((d) => (d.results || []).filter((r) => r.kind === "song" && r.previewUrl).map(fromApple)).catch(() => []);
const deezerSongs = (q, limit) =>
  jsonp(`https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=${limit}&output=jsonp`)
    .then((d) => (d.data || []).filter((t) => t.preview).map(fromDeezer)).catch(() => []);

const AUDIUS_API = "https://api.audius.co/v1";
async function audiusSongs(query, limit) {
  if (!query) return [];
  try {
    const params = new URLSearchParams({ query, limit, app_name: "Crate" });
    const response = await fetch(`${AUDIUS_API}/tracks/search?${params}`, { signal: AbortSignal.timeout(3500) });
    if (!response.ok) return [];
    const { data } = await response.json();
    return data.filter(t => t?.is_streamable && !t.is_stream_gated && !t.is_unlisted &&
      t.title && t.user?.name && t.id && /^[a-zA-Z0-9]+$/.test(t.id)).map(t => ({
        id: `au:${t.id}`, source: "audius", title: t.title, artist: t.user.name, album: "",
        artwork: httpsOnly(t.artwork?.["150x150"]), appleUrl: "",
        audiusPath: t.permalink || "",
        previewUrl: `${AUDIUS_API}/tracks/${t.id}/stream?app_name=Crate`,
      }));
  } catch { return []; }
}

// Search all catalogs at once, merge, drop duplicates, and rank by how well each matches what was typed.
function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}
async function searchSongs(query, limit = 8, partial = null) {
  if (/^audius:/i.test(query)) return audiusSongs(query.slice(7).trim(), limit);
  const words = norm(query).split(" ").filter((w) => w && w !== "by");
  const clean = words.join(" ");
  const requests = [appleSongs(clean, 12), deezerSongs(clean, 12), audiusSongs(query, 12)];
  // A slow catalog should not hold up the first usable suggestions.
  const available = [[], [], []];
  const timer = partial && setTimeout(() => {
    if (available.some(rows => rows.length)) partial(rankSuggestions(words, limit, ...available));
  }, 650);
  try {
    await Promise.all(requests.map(async (request, i) => { available[i] = await request; }));
    return rankSuggestions(words, limit, ...available);
  } finally { clearTimeout(timer); }
}
function rankSuggestions(words, limit, a, d, au) {
  const seen = new Map();
  const near = (w, list) => w.length >= 3 && list.some((x) => Math.abs(x.length - w.length) <= 1 && editDistance(w, x) <= 1);
  const rate = (c, i, n, weight) => {
    const hay = norm(`${c.title} ${c.artist}`);
    const tw = norm(c.title).split(" "), aw = norm(c.artist).split(" ");
    let score = 0;
    for (const w of words) {
      if (tw.includes(w) || aw.includes(w)) score += 3;
      else if (near(w, tw) || near(w, aw)) score += 2; // forgive a one-letter typo ("leo" -> "Lelo")
      else if (hay.includes(w)) score += 1;
    }
    return score + weight * (1 - i / n); // each catalog's own popularity order, Deezer's weighted higher
  };
  const add = (c, score) => {
    const k = songKey(c);
    const prev = seen.get(k);
    if (prev) { prev.score = Math.max(prev.score, score) + 0.5; return; } // in both catalogs: likely the well-known one
    seen.set(k, { c, score });
  };
  d.forEach((c, i) => add(c, rate(c, i, d.length, 1.5)));
  a.forEach((c, i) => add(c, rate(c, i, a.length, 0.5)));
  au.forEach((c, i) => add(c, rate(c, i, au.length, 0.5)));
  return [...seen.values()].sort((x, y) => y.score - x.score).slice(0, limit).map((x) => x.c);
}

// Deezer's artist search and related-artists lists, remembered for this visit (several steps ask about
// the same artists). Every answer also records each artist's fan count for the underground setting.
const dzArtistMemo = new Map(), dzRelatedMemo = new Map();
function deezerArtist(name) {
  const k = primaryArtist(name);
  if (!dzArtistMemo.has(k)) {
    dzArtistMemo.set(k, jsonp(`https://api.deezer.com/search/artist?q=${encodeURIComponent(name)}&limit=5&output=jsonp`)
      .then((d) => {
        const list = d.data || [];
        for (const a of list) noteFans(a.name, a.nb_fan);
        return { exact: list.find((a) => primaryArtist(a.name) === k) || null, first: list[0] || null };
      })
      .catch(() => { dzArtistMemo.delete(k); return { exact: null, first: null, failed: true }; }));
  }
  return dzArtistMemo.get(k);
}
function deezerRelated(id) {
  if (!dzRelatedMemo.has(id)) {
    dzRelatedMemo.set(id, jsonp(`https://api.deezer.com/artist/${id}/related?limit=40&output=jsonp`)
      .then((d) => { const list = d.data || []; for (const a of list) noteFans(a.name, a.nb_fan); return list; })
      .catch(() => { dzRelatedMemo.delete(id); return []; }));
  }
  return dzRelatedMemo.get(id);
}
async function findArtistSongs(artist, count) {
  const want = norm(artist);
  const pickSongs = (list) => {
    const seen = new Set(), out = [];
    for (const c of list) {
      const k = norm(c.title.replace(/\(.*?\)|\[.*?\]/g, ""));
      if (seen.has(k)) continue; // skip the same song on a different release
      seen.add(k); out.push(c);
      if (out.length >= count) break;
    }
    return out;
  };
  const apple = await jsonp(`https://itunes.apple.com/search?entity=song&attribute=artistTerm&limit=200&term=${encodeURIComponent(artist)}`)
    .then((d) => (d.results || []).filter((r) => r.previewUrl && r.kind === "song").map(fromApple)).catch(() => []);
  const exact = apple.filter((c) => norm(c.artist) === want);
  if (exact.length) return pickSongs(exact);
  // Not on Apple under that name: try Deezer's catalog.
  try {
    const found = await deezerArtist(artist);
    const hit = found.exact || (!apple.length ? found.first : null);
    if (hit) {
      const top = await jsonp(`https://api.deezer.com/artist/${hit.id}/top?limit=${Math.max(10, count * 2)}&output=jsonp`);
      const list = (top.data || []).filter((t) => t.preview).map(fromDeezer);
      if (list.length) return pickSongs(list);
    }
  } catch {}
  if (!apple.length) return [];
  const counts = {};
  for (const c of apple) counts[c.artist] = (counts[c.artist] || 0) + 1;
  const topName = Object.entries(counts).sort((x, y) => y[1] - x[1])[0][0];
  return pickSongs(apple.filter((c) => c.artist === topName));
}

// MusicBrainz: a free, open music database with genre tags from listeners. It allows about one request a second.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let mbChain = Promise.resolve();
function mbGet(url) {
  const p = mbChain.then(async () => {
    for (let i = 0; i < 4; i++) {
      const r = await fetch(url).catch(() => null);
      if (r && r.ok) return r.json();
      await sleep(1500 + i * 1200);
    }
    return null;
  });
  mbChain = p.then(() => sleep(1100), () => sleep(1100));
  return p;
}
let mbCache = {};
try { mbCache = JSON.parse(localStorage.getItem("crate.mb")) || {}; } catch {}
const saveMb = () => { try { localStorage.setItem("crate.mb", JSON.stringify(mbCache)); } catch {} };
const JUNK_TAG = /seen live|favou?rite|american|british|english|usa|\buk\b|canadian|australian|swedish|german|french|japanese|female|male|vocalist|singer|band|^\d+s?$|awesome|beautiful|love|best/i;
const GENERIC_TAG = new Set(["rock", "pop", "electronic", "alternative", "indie", "dance", "experimental", "instrumental"]);
// Genre tags for an artist: [[tag, weight 0-1], ...] plus the year they started. Cached on this device.
async function mbArtist(name, curated = false, needId = false) {
  const key = primaryArtist(name);
  const hit = mbCache[key];
  if (hit && (!curated || hit.cur) && (!needId || "id" in hit)) return hit;
  const d = await mbGet(`https://musicbrainz.org/ws/2/artist/?query=${encodeURIComponent(`artist:"${name.replace(/"/g, "")}"`)}&fmt=json&limit=5`);
  if (!d) return { tags: [], begin: null, failed: true };
  const a = (d.artists || []).find((x) => primaryArtist(x.name) === key) || ((d.artists || [])[0]?.score >= 95 ? d.artists[0] : null);
  let raw = (a?.tags || []).map((t) => [t.name.toLowerCase(), t.count || 1]);
  let cur = false;
  if (a && curated) {
    const g = await mbGet(`https://musicbrainz.org/ws/2/artist/${a.id}?inc=genres&fmt=json`);
    if (g && g.genres?.length) { raw = g.genres.map((t) => [t.name.toLowerCase(), t.count || 1]); cur = true; }
  }
  raw = raw.filter(([t, c]) => c > 0 && !JUNK_TAG.test(t)).sort((x, y) => y[1] - x[1]).slice(0, 8);
  const top = raw[0]?.[1] || 1;
  const out = { tags: raw.map(([t, c]) => [t, Math.round((c / top) * 100) / 100]), begin: a?.["life-span"]?.begin ? +a["life-span"].begin.slice(0, 4) : null, cur, id: a?.id || null, found: !!a };
  mbCache[key] = out; saveMb();
  return out;
}
// How much two artists' genre tags overlap (0 to 1). Broad tags like "rock" count for less.
function genreSim(seedTags, candTags) {
  if (!seedTags.length || !candTags.length) return null;
  const w = (t, x) => x * (GENERIC_TAG.has(t) ? 0.4 : 1);
  const cand = new Map(candTags);
  let hit = 0, total = 0;
  for (const [t, x] of seedTags) {
    const ws = w(t, x);
    total += ws;
    if (cand.has(t)) hit += ws * Math.min(1, 0.4 + cand.get(t));
    else {
      const head = t.split(" ").at(-1);
      if (candTags.some(([c]) => c !== t && c.split(" ").at(-1) === head && !GENERIC_TAG.has(c))) hit += ws * 0.3;
    }
  }
  return total ? Math.min(1, hit / total) : null;
}
const mergeTags = (lists) => {
  const m = new Map();
  for (const l of lists) for (const [t, x] of l) m.set(t, (m.get(t) || 0) + x / lists.length);
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
};
const TAG_CASE = { aor: "AOR", "r&b": "R&B", "uk garage": "UK garage", edm: "EDM", idm: "IDM", "k-pop": "K-pop", "j-pop": "J-pop" };
const nameTags = (tags, n = 4) => {
  const specific = tags.filter(([t]) => !GENERIC_TAG.has(t)).map(([t]) => t);
  return (specific.length >= 2 ? specific : tags.map(([t]) => t)).slice(0, n).map((t) => TAG_CASE[t] || t);
};
// Apple's catalog entries for one song (all its releases), asked for once and shared by the steps below.
const appleMemo = new Map();
function appleMatches(s) {
  const k = songKey(s);
  if (!appleMemo.has(k)) {
    appleMemo.set(k, jsonp(`https://itunes.apple.com/search?entity=song&limit=8&term=${encodeURIComponent(`${s.title} ${artistHead(s.artist)}`)}`)
      .then((r) => (r.results || []).filter((x) => x.kind === "song" && songKey({ title: x.trackName, artist: x.artistName }) === k))
      .catch((e) => { appleMemo.delete(k); if (isCancel(e)) throw e; return []; }));
  }
  return appleMemo.get(k);
}
// The other catalog's preview is usually a different part of the song; hearing both keeps a soft intro
// or a quiet bridge from skewing the read. Deezer also knows the real tempo.
async function secondOpinion(s) {
  const out = { bpm: null, emb: null };
  try {
    let dz = null;
    if (String(s.id).startsWith("dz:")) dz = { id: s.id.slice(3) };
    else {
      const r = await jsonp(`https://api.deezer.com/search/track?q=${encodeURIComponent(`${s.title} ${primaryArtist(s.artist)}`)}&limit=5&output=jsonp`);
      dz = (r.data || []).find((t) => songKey(fromDeezer(t)) === songKey(s)) || null;
      if (dz?.preview) { const buf = await fetchPreview(fromDeezer(dz)); if (buf) out.emb = await embedAudio(buf, true); }
    }
    if (dz) { const t = await jsonp(`https://api.deezer.com/track/${dz.id}?output=jsonp`); if (t?.bpm > 40) out.bpm = Math.round(t.bpm); }
    if (String(s.id).startsWith("dz:")) {
      const a = (await appleMatches(s)).find((x) => x.previewUrl);
      if (a) { const buf = await fetchPreview(fromApple(a)); if (buf) out.emb = await embedAudio(buf, true); }
    }
  } catch (e) { if (isCancel(e)) throw e; }
  return out;
}
// Genre and year from Apple, when the song is in their catalog.
async function songMeta(s) {
  if (s.genre !== undefined) return s;
  try {
    // The earliest release, so a 2004 remaster still reads as the 1976 song.
    const hit = (await appleMatches(s)).filter((x) => x.releaseDate).sort((a, b) => a.releaseDate.localeCompare(b.releaseDate))[0];
    return { ...s, genre: hit?.primaryGenreName || "", year: hit?.releaseDate ? hit.releaseDate.slice(0, 4) : "" };
  } catch { return { ...s, genre: "", year: "" }; }
}
