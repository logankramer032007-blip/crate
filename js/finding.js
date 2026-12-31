// Finding candidates: related artists, descriptions, producers and shared listeners.
"use strict";

/* ---------- underground slider: filter by artist size (Deezer fan counts) ---------- */
// The slider is smooth: far left is any size, then it slides (on a log scale) from 10 million fans down to 500.
const FAN_TOP = 1e7, FAN_BOTTOM = 500, SLIDER_MAX = 1000;
const ANY = { max: Infinity, label: "Any size" };
const nice = (n) => { const p = 10 ** Math.max(0, Math.floor(Math.log10(n)) - 1); return Math.round(n / p) * p; };
const sliderToFans = (v) => (v <= 0 ? Infinity : nice(10 ** (Math.log10(FAN_TOP) - (v / SLIDER_MAX) * Math.log10(FAN_TOP / FAN_BOTTOM))));
const fansToSlider = (n) => (!Number.isFinite(n) ? 0 : Math.round(Math.min(SLIDER_MAX, Math.max(1, (Math.log10(FAN_TOP / Math.min(FAN_TOP, Math.max(FAN_BOTTOM, n))) / Math.log10(FAN_TOP / FAN_BOTTOM)) * SLIDER_MAX))));
const levelFor = (max) => (!Number.isFinite(max) ? ANY : { max, label: `Under ${max.toLocaleString()} fans` });
let underMax = Infinity; // exact limit (typed or from the slider)
const levelNow = () => levelFor(underMax);
let fans = {};
try { fans = JSON.parse(localStorage.getItem("crate.fans")) || {}; } catch {}
const saveFans = () => { try { localStorage.setItem("crate.fans", JSON.stringify(fans)); } catch {} };
// Several artists can share a name. Keep the biggest, so a well-known one never passes as small.
const noteFans = (name, n) => { const k = primaryArtist(name); if (Number.isFinite(n) && !(fans[k] > n)) fans[k] = n; };
async function lookupFans(names) {
  const missing = [...new Set(names)].filter((n) => !(primaryArtist(n) in fans)).slice(0, 25);
  await Promise.all(missing.map(async (name) => {
    const d = await deezerArtist(name);
    if (!d.failed && !(primaryArtist(name) in fans)) fans[primaryArtist(name)] = -1; // -1 = unknown size
  }));
  saveFans();
}
const fitsLevel = (key, lvl) => lvl.max === Infinity || (key in fans && fans[key] >= 0 && fans[key] <= lvl.max);
const fanText = (n) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M fans` : n >= 1e3 ? `${Math.round(n / 1e3)}K fans` : `${n} fans`;

/* ---------- discovering new artists (Deezer's free related-artists data, Apple previews) ---------- */
const DISCOVER_ARTISTS = 15, SONGS_PER_NEW = 2;
async function discoverFrom(seedArtists, job, lvl = ANY, perSeed = DISCOVER_ARTISTS, songsPer = SONGS_PER_NEW) {
  const mine = myArtists();
  for (const artist of seedArtists.slice(0, MAX_PICKS)) {
    // Remember discovery per size band (not per exact number), so small slider nudges don't redo it.
    const key = "crate.disc." + norm(artist) + (lvl.max === Infinity ? "" : ".b" + Math.round(Math.log10(lvl.max) * 4));
    let done = false;
    try { done = !!localStorage.getItem(key); } catch {}
    if (done && !recentLists.length && !taste.banned.length && !taste.passes.length) continue;
    // Existing seeds can surface further related artists on subsequent searches.
    const limit = done ? Math.min(3, perSeed) : perSeed;
    check(job);
    let related = [];
    try {
      status(`Finding artists related to ${artist}…`);
      const found = await deezerArtist(artist);
      const hit = found.exact || found.first;
      if (!hit) continue;
      let pool = await deezerRelated(hit.id);
      if (lvl.max !== Infinity && pool.filter((a) => a.nb_fan <= lvl.max).length < 8) {
        // Not enough small artists one step away: look at who's related to the smallest of them.
        status(`Digging deeper for smaller artists like ${artist}…`);
        for (const a of [...pool].sort((x, y) => x.nb_fan - y.nb_fan).slice(0, 4)) {
          check(job);
          pool = pool.concat(await deezerRelated(a.id));
        }
      }
      saveFans();
      related = [...new Map(pool.filter((a) => a.nb_fan <= lvl.max).map((a) => [norm(a.name), a])).values()]
        .map((a) => a.name).filter((n) => !mine.has(primaryArtist(n)) && primaryArtist(n) !== primaryArtist(artist));
      check(job);
    } catch (e) { if (isCancel(e)) throw e; continue; } // discovery is a bonus; never block the search on it
    const have = new Set([...songs.values()].map((s) => primaryArtist(s.artist)));
    const todo = related.filter(n => !have.has(primaryArtist(n)) && !taste.banned.includes(primaryArtist(n))).slice(0, limit);
    let k = 0;
    for (const name of todo) {
      check(job);
      k++;
      status(`Discovering new artists like ${artist}: listening to ${name} (${k} of ${todo.length})…`);
      try { await listenToAll(await findArtistSongs(name, songsPer), job, { discovered: true, foundVia:"related" }); } catch (e) { if (isCancel(e)) throw e; }
      updateStat();
    }
    try { localStorage.setItem(key, String(Date.now())); } catch {}
  }
}

/* ---------- finding artists from the description itself ---------- */
// Listen to one song from each of these Deezer tracks' artists, skipping artists Crate already knows.
async function listenToTracks(tracks, job, label, max) {
  const have = new Set([...songs.values()].map((s) => primaryArtist(s.artist)));
  const mine = myArtists();
  const seen = new Set(), todo = [];
  for (const t of tracks) {
    const k = primaryArtist(t.artist?.name || "");
    if (!k || have.has(k) || mine.has(k) || seen.has(k) || !t.preview || taste.banned.includes(k)) continue;
    seen.add(k); todo.push(t);
    if (todo.length >= max) break;
  }
  check(job);
  if (todo.length) status(`${label} · Listening to ${todo.length} artists…`);
  await listenToAll(todo.map(t => fromDeezer(t)), job, {discovered:true,foundVia:"playlist"});
  check(job);
  updateStat();
  return todo.length;
}
// Turn the breakdown into searches people actually name playlists after: styles, mood + style, the moment it fits.
function descQueries(profile) {
  const top = (cat, n) => strongest(profile, cat, n, 1, 0.3).map((t) => t.w);
  const [s1, s2] = top("style", 2), [m1] = top("mood", 1), [set1] = top("setting", 1), [v1] = top("vocals", 1);
  const moodWord = (m1 || "").split(/[ ,]/)[0];
  const q = [s1, moodWord && s1 ? `${moodWord} ${s1}` : "", s2, set1 ? set1.replace(/^(a|an|the) /, "").replace(/-/g, " ") : "",
    s1 && s2 ? `${s1} ${s2}` : "", v1 && /falsetto|whisper|drawl|shouted|harmon/.test(v1) && s1 ? `${s1} ${v1.split(" ").slice(-2).join(" ")}` : ""];
  return [...new Set(q.filter(Boolean))].slice(0, 5);
}
// Method 1: search Deezer's human-made playlists for the description and listen to new artists on them.
async function discoverByDescription(profile, job, lvl, tags = [], year = null) {
  const g = nameTags(tags, 3);
  const dec = year ? `${String(Math.floor(year / 10) * 10).slice(2)}s` : "";
  const queries = g.length ? [...new Set([dec && `${dec} ${g[0]}`, g[0], dec && g[1] && `${dec} ${g[1]}`, g[1], g[2]].filter(Boolean))].slice(0, 4) : descQueries(profile);
  const counts = new Map(), byArtist = new Map();
  const ids = new Set();
  for (const q of queries) {
    check(job);
    status(`Searching playlists for "${q}"…`);
    try {
      const pl = await jsonp(`https://api.deezer.com/search/playlist?q=${encodeURIComponent(q)}&limit=3&output=jsonp`);
      for (const p of (pl.data || []).slice(0, 2)) if (p.id) ids.add(String(p.id));
    } catch (e) { if (isCancel(e)) throw e; }
  }
  // Fetch two playlists at a time. Each playlist gets one vote per artist,
  // even if several queries found it or it contains an artist's whole album.
  const unique = [...ids];
  for (let i = 0; i < unique.length; i += 2) {
    check(job);
    const pair = await Promise.allSettled(unique.slice(i, i+2).map(id =>
      jsonp(`https://api.deezer.com/playlist/${id}/tracks?limit=60&output=jsonp`)));
    check(job);
    for (const result of pair) {
      if (result.status === "rejected") {
        if (isCancel(result.reason)) throw result.reason;
        continue;
      }
      const seen = new Set();
      for (const t of result.value?.data || []) {
        const k = primaryArtist(t.artist?.name || "");
        if (!k || !t.preview || seen.has(k) || taste.banned.includes(k)) continue;
        seen.add(k);
        counts.set(k, (counts.get(k) || 0) + 1);
        if (!byArtist.has(k)) byArtist.set(k, t);
      }
    }
  }
  // Artists on several matching playlists first; a little shuffle so each search brings fresh faces.
  let ranked = [...byArtist.entries()].map(([k, t]) => ({ k, t, c: counts.get(k) + Math.random() * 0.9 })).sort((a, b) => b.c - a.c);
  const have = new Set([...songs.values()].map((s) => primaryArtist(s.artist)));
  ranked = ranked.filter((x) => !have.has(x.k)).slice(0, 40);
  if (lvl.max !== Infinity) {
    status("Checking how big the playlist artists are…");
    await lookupFans(ranked.map((x) => x.t.artist.name));
    ranked = ranked.filter((x) => fitsLevel(x.k, lvl));
  }
  return listenToTracks(ranked.map((x) => x.t), job, "Finding artists that fit the description", 10);
}
/* ---------- producers ---------- */
// Producers tend to stay in one sound, so other artists a song's producer worked with are strong leads.
// The credits come from Wikidata, a free open database. Well-known songs usually have them; small releases often don't.
let prodCache = {};
try { prodCache = JSON.parse(localStorage.getItem("crate.prod")) || {}; } catch {}
const saveProd = () => { try { localStorage.setItem("crate.prod", JSON.stringify(prodCache)); } catch {} };
async function wdJSON(url, ms = 10000) {
  const c = new AbortController(), t = setTimeout(() => c.abort(), ms);
  try { const r = await fetch(url, { signal: c.signal }); return r.ok ? await r.json() : null; } catch { return null; } finally { clearTimeout(t); }
}
const sparql = (q) => wdJSON("https://query.wikidata.org/sparql?format=json&query=" + encodeURIComponent(q), 12000);
const notQid = (n) => n && !/^Q\d+$/.test(n);
async function producersOf(title, artist) {
  const ck = norm(title + "|" + artist);
  if (prodCache[ck]) return prodCache[ck];
  const clean = title.replace(/\s*[([].*?[)\]]\s*/g, " ").replace(/\s+-\s+.*$/, "").trim() || title;
  const found = await wdJSON(`https://www.wikidata.org/w/api.php?format=json&origin=*&action=wbsearchentities&language=en&type=item&limit=12&search=${encodeURIComponent(clean)}`);
  const ids = (found?.search || []).map((x) => "wd:" + x.id);
  if (!found) return null; // couldn't reach Wikidata: try again another time
  const a = primaryArtist(artist);
  let out = [];
  if (ids.length) {
    // The song itself, or the album it's on, with its performer so "Get Lucky" by Daft Punk isn't mixed up with another "Get Lucky".
    const r = await sparql(`SELECT ?perfLabel ?prod ?prodLabel WHERE { VALUES ?w { ${ids.join(" ")} } ?w wdt:P175 ?perf . { ?w wdt:P162 ?prod } UNION { ?w wdt:P361 ?alb . ?alb wdt:P162 ?prod } SERVICE wikibase:label { bd:serviceParam wikibase:language "en". } }`);
    if (!r) return null;
    const prods = new Map();
    for (const b of r.results.bindings) {
      if (primaryArtist(b.perfLabel.value) !== a) continue;
      const name = b.prodLabel.value;
      if (!notQid(name) || primaryArtist(name) === a) continue; // the band producing itself says nothing new
      prods.set(b.prod.value.split("/").pop(), name);
    }
    const top = [...prods.entries()].slice(0, 3);
    if (top.length) {
      const r2 = await sparql(`SELECT DISTINCT ?prod ?artistLabel WHERE { VALUES ?prod { ${top.map(([id]) => "wd:" + id).join(" ")} } ?w wdt:P162 ?prod ; wdt:P175 ?artist . SERVICE wikibase:label { bd:serviceParam wikibase:language "en". } } LIMIT 400`);
      out = top.map(([id, name]) => ({
        name,
        artists: [...new Set((r2?.results.bindings || []).filter((b) => b.prod.value.endsWith("/" + id)).map((b) => b.artistLabel.value).filter((n) => notQid(n) && primaryArtist(n) !== a))],
      }));
    }
  }
  prodCache[ck] = out; saveProd();
  return out;
}
// Look up who produced these songs, then listen to other artists those producers worked with.
// Returns which artists share a producer with your songs, so the ranking can favor them.
// Transfer at most one artist between equally costly two-preview sources.
// Require independent sessions and use one explicit vote per artist. These
// observations are exposure-biased, so never eliminate either source.
function sourceShift() {
  if (paused) return 0;
  const rate = source => {
    const votes = new Map();
    for (const e of journal) if (e.source === source && Math.abs(e.y) === 1) votes.set(e.artist,e);
    const examples = [...votes.values()];
    if (examples.length < 10 || new Set(examples.map(e => e.session)).size < 4) return null;
    return examples.reduce((n,e) => n+e.y,0)/(examples.length+8);
  };
  const p = rate("producer"), l = rate("audience");
  return p == null || l == null || Math.abs(p-l)<0.35 ? 0 : Math.sign(p-l);
}
async function discoverByProducers(seeds, job, lvl, max = 8 + sourceShift()) {
  const links = new Map(), credits = [];
  const list = seeds.filter(Boolean).slice(0, 6), until = Date.now() + 30000;
  let k = 0;
  for (const s of list) {
    if (Date.now() > until) break; // Wikidata is slow today: the rest of the search matters more
    check(job);
    k++;
    status(`Looking up who produced "${s.title}" (${k} of ${list.length})…`);
    const ps = await producersOf(s.title, s.artist);
    check(job);
    for (const p of ps || []) {
      credits.push({ song: s, name: p.name });
      for (const n of p.artists) { const key = primaryArtist(n); if (key && !links.has(key)) links.set(key, { producer: p.name, name: n }); }
    }
  }
  const mine = myArtists(), seedKeys = new Set(list.map((s) => primaryArtist(s.artist)));
  for (const key of seedKeys) links.delete(key);
  let cands = [...links.entries()].filter(([key]) => !mine.has(key)).slice(0, 30);
  if (lvl.max !== Infinity && cands.length) {
    try { await lookupFans(cands.map(([, v]) => v.name)); } catch (e) { if (isCancel(e)) throw e; }
    cands = cands.filter(([key]) => fitsLevel(key, lvl));
  }
  const have = new Set([...songs.values()].map((x) => primaryArtist(x.artist)));
  const todo = cands.filter(([key]) => !have.has(key) && !taste.banned.includes(key)).slice(0, max);
  let n = 0;
  for (const [, v] of todo) {
    check(job);
    n++;
    status(`Same producer: listening to ${v.name}, who also worked with ${v.producer} (${n} of ${todo.length})…`);
    try { await listenToAll(await findArtistSongs(v.name, 2), job, { discovered: true, foundVia:"producer" }); } catch (e) { if (isCancel(e)) throw e; }
  }
  updateStat();
  return { links: new Map([...links].map(([key, v]) => [key, v.producer])), credits };
}
/* ---------- ListenBrainz: artists real listeners play in the same sessions ---------- */
// ListenBrainz (free, open, from the same nonprofit as MusicBrainz) works out which artists people play
// together from millions of real listens. Its data is public domain, so it's fine for a paid app too.
const LB_ALG = "session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30";
let lbCache = {};
try { lbCache = JSON.parse(localStorage.getItem("crate.lb")) || {}; } catch {}
const saveLb = () => { try { localStorage.setItem("crate.lb", JSON.stringify(lbCache)); } catch {} };
async function lbSimilar(mbid) {
  if (lbCache[mbid]) return lbCache[mbid];
  const d = await wdJSON(`https://labs.api.listenbrainz.org/similar-artists/json?artist_mbids=${mbid}&algorithm=${LB_ALG}`, 12000);
  if (!Array.isArray(d)) return null; // couldn't reach it: try again another time
  const top = d[0]?.score || 1;
  const list = d.filter((a) => a.name).slice(0, 60).map((a) => [a.name, Math.round((a.score / top) * 100) / 100]);
  lbCache[mbid] = list;
  try { saveLb(); } catch {}
  return list;
}
// Listen to the artists your artists' listeners also play. Returns how strongly each artist is linked
// (0 to 1, higher when several of your artists point to them) and which of your artists links them.
async function discoverByListeners(seedNames, job, lvl, max = 10 - sourceShift()) {
  const links = new Map();
  const seeds = [...new Map(seedNames.filter(Boolean).map((n) => [primaryArtist(n), artistHead(n)])).values()].slice(0, 5);
  let k = 0;
  for (const name of seeds) {
    check(job);
    k++;
    status(`Seeing what people who play ${name} also play (${k} of ${seeds.length})…`);
    const info = await orCancel(mbArtist(name, false, true), job);
    check(job);
    if (!info.id) continue;
    const list = await lbSimilar(info.id);
    check(job);
    for (const [n, x] of list || []) {
      const key = primaryArtist(n);
      const cur = links.get(key) || { name: n, strength: 0, seed: name };
      cur.strength += x / seeds.length;
      if (x / seeds.length > 0) links.set(key, cur);
    }
  }
  const mine = myArtists(), seedKeys = new Set(seeds.map(primaryArtist));
  for (const key of seedKeys) links.delete(key);
  let cands = [...links.entries()].filter(([key]) => !mine.has(key)).sort((a, b) => b[1].strength - a[1].strength).slice(0, 30);
  if (lvl.max !== Infinity && cands.length) {
    await lookupFans(cands.map(([, v]) => v.name));
    check(job);
    cands = cands.filter(([key]) => fitsLevel(key, lvl));
  }
  const have = songsByArtist();
  const todo = cands.filter(([key]) => !have.has(key) && !taste.banned.includes(key)).slice(0, max);
  let n = 0;
  for (const [, v] of todo) {
    check(job);
    n++;
    status(`Listeners also play: listening to ${v.name} (${n} of ${todo.length})…`);
    try { await listenToAll(await findArtistSongs(v.name, 2), job, { discovered: true, foundVia:"audience" }); } catch (e) { if (isCancel(e)) throw e; }
  }
  updateStat();
  return new Map([...links].map(([key, v]) => [key, { strength: Math.min(1, v.strength), seed: v.seed }]));
}
// Method 2: follow the vibe outward from the best new matches to the artists related to them.
async function snowball(groups, job, lvl) {
  const seeds = groups.filter((g) => g.isNew).slice(0, 3);
  const pool = [];
  for (const g of seeds) {
    const key = "crate.snow." + g.key + (lvl.max === Infinity ? "" : ".b" + Math.round(Math.log10(lvl.max) * 4));
    try { if (localStorage.getItem(key)) continue; } catch {}
    check(job);
    status(`Following the trail from ${g.name}…`);
    try {
      const found = await deezerArtist(g.name);
      const hit = found.exact || found.first;
      if (!hit) continue;
      for (const a of (await deezerRelated(hit.id)).slice(0, 20)) if (a.nb_fan <= lvl.max) pool.push(a);
      try { localStorage.setItem(key, "1"); } catch {}
    } catch (e) { if (isCancel(e)) throw e; }
  }
  saveFans();
  const have = new Set([...songs.values()].map((s) => primaryArtist(s.artist)));
  const names = [...new Map(pool.filter((a) => !have.has(primaryArtist(a.name))).map((a) => [primaryArtist(a.name), a.name])).values()].slice(0, 6);
  let n = 0;
  for (const name of names) {
    check(job);
    n++;
    status(`Following the trail: listening to ${name} (${n} of ${names.length})…`);
    try { await listenToAll(await findArtistSongs(name, 1), job, { discovered: true, foundVia:"snowball" }); } catch (e) { if (isCancel(e)) throw e; }
  }
  updateStat();
  return names.length;
}
