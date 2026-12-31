// Scoring candidates and choosing which artists and songs make the list.
"use strict";

/* ---------- results: 10 artists that fit the vibe, each with their songs ranked ---------- */
const ARTISTS = 10, SONGS_MAX = 4, SONGS_TO_HEAR = 6;
// Discover shows one song from each of 15 artists. Crate hears 3 songs per artist to pick that one;
// "More by this artist" hears the rest only when someone asks.
const DISCOVER_N = 15, DISCOVER_HEAR = 3, MORE_HEAR = 8;
const shownOf = (g) => (g.open ? g.songs : g.songs.slice(0, 1));
// Only keep an artist's songs that match the vibe almost as well as their best one (up to 4; often fewer).
const SONG_GAP = 0.04;
function myArtists() {
  return new Set([...songs.values()].filter((s) => !s.discovered).map((s) => primaryArtist(s.artist)));
}
// "Will they like it?" = how close it sounds to your songs, how well it fits their description,
// plus a little of your overall taste. Each part is put on the same scale before mixing.
// Keep only the k nearest playlist tracks. No per-candidate full playlist sort.
function seedSimilarity(target, targets) {
  const w = targets?.w ?? 0.5;
  if (!targets || targets.length < 2 || w >= 1) return e => dot(target, e);
  const k = Math.min(targets.k ?? 3, targets.length);
  const best = new Float64Array(k);
  return e => {
    best.fill(-Infinity);
    for (const seed of targets) {
      const d = dot(seed, e);
      if (d <= best[k - 1]) continue;
      let i = k - 1;
      while (i && d > best[i - 1]) { best[i] = best[i - 1]; i--; }
      best[i] = d;
    }
    let total = 0;
    for (const d of best) total += d;
    return w * dot(target, e) + (1 - w) * total / k;
  };
}

function spread(xs) {
  const m = xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length || 1));
  return { m, sd: sd > 1e-6 ? sd : 1 };
}
const bounded = x => Math.max(-2, Math.min(2, x));

// Learn deviations from this sound, rather than rewarding similarity to the
// seed twice. A rating in a different musical neighborhood has no vote here.
function localPreference(ids, target, exclude, rows, positive) {
  const examples = ids.map(id => songs.get(id)).filter(s => s && !exclude.has(s.id) &&
    !taste.banned.includes(primaryArtist(s.artist)) && (!positive || !hiddenTrack(s)));
  if (!examples.length) return null;
  const relevant = examples.map(s => rows.get(s.emb)).filter(r => r && r.za > 0)
    .sort((a,b) => b.za - a.za);
  const direction = new Float32Array(target.length);
  const artists = new Set();
  let mass = 0;
  for (const r of relevant) {
    const key = primaryArtist(r.s.artist);
    if (artists.has(key)) continue;
    const e = r.s.emb, parallel = dot(e, target);
    if (parallel > 0.9999) continue;
    artists.add(key);
    const weight = Math.min(1, r.za);
    mass += weight;
    for (let i = 0; i < direction.length; i++) direction[i] += weight * (e[i] - parallel * target[i]);
    if (artists.size === 12) break;
  }
  if (!mass) return null;
  const v = unit(direction);
  const {m, sd} = spread(Array.from(rows.values(), r => dot(v, r.s.emb)));
  const confidence = mass / (mass + 2);
  return e => confidence * bounded((dot(v, e) - m) / sd);
}

function makeScorer(target, exclude, desc, targets = null) {
  const similarity = seedSimilarity(target, targets);
  const stats = desc ? traitStats(desc.vecs) : null;
  const focus = desc?.focus || [];
  const rows = new Map();
  function features(s) {
    const e = s.emb;
    const prof = desc ? profileOf(e, desc.vecs, stats) : null;
    const r = {s, sim:similarity(e), prof,
      traits: desc ? descScoreOf(desc.weights, prof) : 0,
      text: desc?.textEmb ? dot(desc.textEmb, e) : 0,
      avoid: desc?.avoid?.length ? Math.max(...desc.avoid.map(a => dot(a,e))) : 0};
    rows.set(e, r);
    return r;
  }
  const all = Array.from(songs.values(), features);
  const A = spread(all.map(r => r.sim));
  const D = desc && spread(all.map(r => r.traits));
  const X = desc?.textEmb && spread(all.map(r => r.text));
  const V = desc?.avoid?.length && spread(all.map(r => r.avoid));
  for (const r of all) r.za = (r.sim - A.m) / A.sd;
  const likes = paused ? null : localPreference(taste.likes, target, exclude, rows, true);
  const passes = paused ? null : localPreference(taste.passes, target, exclude, rows, false);
  const model = !paused && journal.length && globalThis.CrateLearning
    ? CrateLearning.train(journal,target) : null;
  // Match each category against its strongest seed cues independently.
  const seed = desc && profileOf(target,desc.vecs,stats);
  const axes = seed && CAT_IDX.map(indices => {
    const top = [...indices].sort((a,b) => seed[b]-seed[a]).slice(0,3);
    const total = top.reduce((sum,i) => sum+Math.max(0,seed[i]),0);
    return top.map(i => [i, Math.max(0,seed[i])/(total || 1)]);
  });
  const scorer = s => {
    const r = rows.get(s.emb) || features(s);
    if (r.result) return r.result;
    const {sim, prof} = r;
    const za = r.za ?? (sim - A.m) / A.sd;
    const zd = D ? bounded((r.traits - D.m) / D.sd) : 0;
    const zx = X ? bounded((r.text - X.m) / X.sd) : 0;
    // Audio remains the anchor. Missing text gives its share back to audio.
    const match = !desc ? za : X ? 0.60*za + 0.25*zd + 0.15*zx : 0.72*za + 0.28*zd;
    const emphasis = focus.length ? focus.reduce((sum,i) => sum + bounded(prof[i]), 0) / focus.length : 0;
    const history = 0.12 * ((likes?.(s.emb) || 0) - Math.max(0, passes?.(s.emb) || 0));
    const avoid = V ? Math.max(0, bounded((r.avoid - V.m) / V.sd)) : 0;
    const mix = (focus.length ? 0.74*match + 0.26*emphasis : match) + history - 0.22*avoid;
    const categories = axes ? axes.map(axis => bounded(axis.reduce((sum,[i,w]) => sum+w*prof[i],0))) : Array(7).fill(0);
    const novelty = s.discovered ? 1 - Math.min(2,(shownBefore[primaryArtist(s.artist)] || 0)/2) : -1;
    const signals = [bounded(za),...categories,novelty,zd,zx];
    const adjustment = model?.score(signals) || 0;
    return r.result = {sim, prof, signals, base:mix, adjustment, fit: X ? (zd + zx)/2 : zd, score:A.m + A.sd*(mix+adjustment)};
  };
  scorer.session = crypto.randomUUID?.() || String(Date.now()) + Math.random();
  scorer.novelty = model?.weights[8] || 0;
  scorer.scale = A.sd; scorer.mean = A.m;
  return scorer;
}
// The library sorted into artists, rebuilt only when the library changes.
let byArtist = null, byArtistAt = -1;
function songsByArtist() {
  if (byArtistAt !== libVersion) {
    byArtist = new Map();
    for (const s of songs.values()) { const k = primaryArtist(s.artist); if (!byArtist.has(k)) byArtist.set(k, []); byArtist.get(k).push(s); }
    byArtistAt = libVersion;
  }
  return byArtist;
}
function groupFor(key, scorer, exclude, recent) {
  const seen = new Set();
  const list = (songsByArtist().get(key) || []).filter(s => {
    const id = recording(s);
    if (exclude.has(s.id) || blocked(s) || recent.tracks.has(id) || seen.has(id)) return false;
    seen.add(id);
    return true;
  })
    .map((s) => ({ s, ...scorer(s) })).sort((a, b) => b.score - a.score);
  if (!list.length) return null;
  const names = {};
  for (const x of list) { const a = artistHead(x.s.artist); names[a] = (names[a] || 0) + 1; }
  const name = Object.entries(names).sort((a, b) => b[1] - a[1])[0][0];
  const best = list[0].score;
  const keep = list.filter((x, i) => i === 0 || x.score >= best - SONG_GAP).slice(0, SONGS_MAX);
  // Discover presents the lead. Consistency is more useful for allocating extra listening.
  return { key, name, songs: keep, heard: list.length, score: 0.85 * best + 0.15 * (list[1]?.score ?? best), fit: list[0].fit || 0 };
}
async function pickArtists(target, exclude, seedKeys, lvl = ANY, desc = null, skip = new Set(), n = ARTISTS, targets = null, job = null) {
  const mine = myArtists(), scorer = makeScorer(target, exclude, desc, targets);
  const ARTISTS_WANTED = n, CHECK = Math.max(40, n + 20); // most checks are answered from the saved cache
  const recent = recentExclusions();
  const keys = [...songsByArtist().keys()].filter(k => k && !seedKeys.has(k) && !skip.has(k) && !recent.artists.has(k));
  // Artists you've already been shown slide down a bit each time, so repeat searches bring new names.
  // Sharing a producer with your songs, or being played by the same listeners, is a strong hint of the
  // same niche: both push an artist up the list. Your tuning sliders and learned taste count too (see rankOf).
  const tune = activeTune();
  if (desc) desc.tune = tune;
  const rank = (g) => rankOf(g, desc, scorer.scale, tune);
  const groups = keys.filter((k) => !taste.banned.includes(k)).map((k) => groupFor(k, scorer, exclude, recent)).filter(Boolean)
    .map((g) => ({ ...g, isNew: !mine.has(g.key), producer: desc?.producers?.get(g.key) || null, listeners: desc?.listeners?.get(g.key) || null }));
  if (tune) tune.mid = medianBegin(groups);
  groups.sort((a, b) => rank(b) - rank(a));
  const vouched = (g) => g.producer || (g.listeners && g.listeners.strength >= 0.15);
  let fresh = groups.filter((g) => g.isNew);
  // Drop artists that clash with the description, as long as enough others are left.
  if (desc && !desc.focus?.length) {
    const fits = fresh.filter((g) => vouched(g) || g.fit > -0.15 || g.songs[0].sim >= scorer.mean + scorer.scale);
    if (fits.length >= ARTISTS_WANTED + 3) fresh = fits;
  }
  // Same general sound means the same kind of music: check the top candidates' genre tags (and era)
  // against your song's, push matches up, and drop the ones with nothing in common.
  // Artist size first (it's quick), so the slower genre checks are spent on artists that can be shown.
  let shortBy = 0;
  if (lvl.max !== Infinity) {
    const names = fresh.slice(0, 50).map((g) => g.name);
    for (let i = 0; i < names.length; i += 25) { await orCancel(lookupFans(names.slice(i, i + 25)), job); check(job); }
    const fit = fresh.filter((g) => fitsLevel(g.key, lvl));
    shortBy = Math.max(0, ARTISTS_WANTED - fit.length);
    // Not enough at this level yet: fill with the smallest of the rest, so there's still something to hear.
    const rest = fresh.filter((g) => !fit.includes(g)).sort((a, b) => (fans[a.key] ?? 9e9) - (fans[b.key] ?? 9e9));
    fresh = [...fit, ...rest.slice(0, shortBy)];
  }
  // Same general sound means the same kind of music. Going down the list, check each artist's genre tags
  // (and era) against your song's, until there are enough that fit: nobody unchecked reaches the list.
  if (desc?.tags?.length && fresh.length) {
    // Wrong-artist checks: an artist MusicBrainz doesn't know at all is often a name mix-up (or too obscure
    // to vouch for), so it's pushed down; one from a different genre, or from another era with no genre
    // in common, is dropped unless listeners or a shared producer vouch for it.
    const bonus = (g) => (g.genre == null ? (g.unknown ? -0.35 : -0.1) : 1.4 * (g.genre - 0.3)) - (g.era != null && g.era > 25 ? 0.5 : 0);
    const clash = (g) => !vouched(g) && ((g.genre != null && g.genre < 0.1) || (g.era != null && g.era > 25 && (g.genre == null || g.genre < 0.2)));
    const passed = [], checked = [], unsure = [];
    let k = 0;
    for (const g of fresh) {
      if (passed.length >= ARTISTS_WANTED + 4 || checked.length >= CHECK) break;
      check(job);
      if (!mbCache[g.key]) { k++; status(`Checking what kind of music each match is (${k})…`); }
      const info = await orCancel(mbArtist(g.name), job);
      check(job);
      g.genre = genreSim(desc.tags, info.tags);
      g.era = info.begin && desc.year ? Math.abs(info.begin - desc.year) : null;
      g.begin = info.begin || null;
      g.unknown = !info.failed && info.found === false; // MusicBrainz has never heard of this name
      g.adj = vouched(g) ? Math.max(0, scorer.scale * bonus(g)) : scorer.scale * bonus(g);
      checked.push(g);
      // MusicBrainz didn't answer in time (it limits how fast it can be asked): unchecked, so only used if needed.
      if (info.failed && !vouched(g)) unsure.push(g);
      else if (!clash(g)) passed.push(g);
    }
    // Too few fit: top up with the unchecked ones, then the closest of the rest, rather than show a short list.
    const need = (list) => list.sort((a, b) => rank(b) - rank(a)).slice(0, Math.max(0, ARTISTS_WANTED - passed.length));
    const topUp = need(unsure);
    const extra = need(checked.filter((g) => !passed.includes(g) && !unsure.includes(g))).slice(0, Math.max(0, ARTISTS_WANTED - passed.length - topUp.length));
    fresh = [...passed, ...topUp, ...extra].sort((a, b) => rank(b) - rank(a));
  }
  // New artists first; only fall back to artists you know if there aren't 10 new ones yet.
  const out = fresh.slice(0, ARTISTS_WANTED);
  // One near-tie opportunity. Keep the strongest results and the size filter.
  if (out.length >= 10 && fresh.length > out.length && lvl.max === Infinity && targets?.w !== 0.15) {
    const last = out.at(-1);
    const margin = scorer.scale * Math.max(0.04, 0.20 + scorer.novelty);
    const alternatives = fresh.slice(out.length,out.length+8).filter(g =>
      rank(g) >= rank(last)-margin && g.score >= last.score-margin);
    const anchors = out.slice(0,-1).map(g => g.songs[0].s.emb);
    const distance = g => 1-Math.max(...anchors.map(e => dot(e,g.songs[0].s.emb)));
    const alt = alternatives.reduce((best,g) => distance(g)>distance(best) ? g : best,last);
    if (alt !== last && distance(alt)>distance(last)+0.04) {
      alt.exploring = true;
      out[out.length-1] = alt;
    }
  }
  for (const g of groups) { if (out.length >= ARTISTS_WANTED) break; if (!g.isNew) out.push(g); }
  // The wider pool (already checked and size-filtered) lets the tuning sliders re-rank instantly.
  const pool = [...fresh.slice(0, 80), ...groups.filter((g) => !g.isNew).slice(0, 10)];
  return { groups: out.sort((a, b) => rank(b) - rank(a)), scorer, shortBy, pool, recent };
}
// More from the artists you picked: their other songs that fit this vibe (the playlist section's "artists already on it").
async function sameArtistsDiscover(state, job) {
  const seeds = state.seedIds.map((id) => songs.get(id)).filter(Boolean);
  const seedSongKeys = new Set(seeds.map(songKey));
  const keys = [...new Set(seeds.map((s) => primaryArtist(s.artist)))];
  const names = new Map(seeds.map((s) => [primaryArtist(s.artist), artistHead(s.artist)]));
  let k = 0;
  for (const key of keys) {
    check(job); k++;
    status(`Listening to more by ${names.get(key)} (${k} of ${keys.length})… Cancel to stop here.`);
    let list = [];
    try { list = await findArtistSongs(names.get(key), 4); } catch {}
    await listenToAll(list, job, { discovered: false }, (r) => seedSongKeys.has(songKey(r)) || !!songByKey(r) || primaryArtist(r.artist) !== key);
  }
  updateStat();
  const seen = new Set(seedSongKeys), per = new Map(), out = [];
  const pool = [...songs.values()].filter((s) => keys.includes(primaryArtist(s.artist)) && !state.exclude.has(s.id) && !blocked(s) && !state.recent.tracks.has(recording(s)))
    .map((s) => ({ s, ...state.scorer(s) })).map((x) => ({ ...x, z: (x.score - state.scorer.mean) / state.scorer.scale }))
    .filter((x) => x.z > 0.2).sort((a, b) => b.score - a.score);
  for (const x of pool) {
    const sk = songKey(x.s), a = primaryArtist(x.s.artist);
    if (seen.has(sk) || (per.get(a) || 0) >= 3) continue;
    seen.add(sk); per.set(a, (per.get(a) || 0) + 1); out.push(x);
    if (out.length >= 6) break;
  }
  state.same = out;
  drawSameS(state);
}
function drawSameS(state) {
  const same = state.same || [];
  $("sameS").classList.toggle("hidden", !same.length);
  const ol = $("sameList"); ol.textContent = "";
  same.forEach((x, i) => {
    const hits = state.desc && x.prof ? matchedTraits(state.desc.weights, x.prof) : [];
    ol.append(miniRow(x.s, i, `${x.s.artist} · an artist you picked`, hits.length ? `Matches ${state.desc?.many ? "your songs'" : "your song's"} ${listWords(hits.slice(0, 3))}.` : ""));
  });
  if (same.length) rememberList(state, "discover", same.map((x) => x.s));
  paintButtons();
}
$("copyS").addEventListener("click", async () => {
  const st = lastSearch?.state; if (!st) return;
  const items = [...st.groups.flatMap((g) => shownOf(g).map((x) => x.s)), ...(st.same || []).map((x) => x.s)];
  const text = items.map((s) => `${s.title} - ${s.artist}`).join("\n");
  try { await navigator.clipboard.writeText(text); }
  catch { const ta = document.createElement("textarea"); ta.value = text; document.body.append(ta); ta.select(); document.execCommand("copy"); ta.remove(); }
  $("copyS").textContent = "Copied!"; setTimeout(() => ($("copyS").textContent = "Copy list"), 1800);
});
// Listen to more songs by each chosen artist, re-ranking their lists as new songs come in.
// Share one catalog request across the quick pass, both deeper passes and More by.
// Weak keys keep the cache scoped to the result group. Empty lookups can retry.
const catalogs = new WeakMap();
async function catalogFor(g, count) {
  if (!catalogs.has(g)) catalogs.set(g, findArtistSongs(g.name, Math.max(9, count)).catch(() => []));
  const request = catalogs.get(g);
  const list = await request;
  if (!list.length && catalogs.get(g) === request) catalogs.delete(g);
  return list.slice(0, count);
}

function updateGroup(g, fresh, pinned) {
  const lead = g.songs[0];
  const changed = lead && lead.s.id !== fresh.songs[0].s.id;
  g.heard = fresh.heard;
  g.score = fresh.score;
  g.fit = fresh.fit;
  g.alternative = !!(pinned && changed && fresh.songs[0].score > lead.score);
  g.songs = pinned && changed ? [lead, ...fresh.songs.filter(x => x.s.id !== lead.s.id)] : fresh.songs;
}

async function deepen(state, job, hear = SONGS_TO_HEAR) {
  const { groups, scorer, exclude } = state;
  const owner = state.owner || state;
  const listFor = g => g && catalogFor(g, hear);
  const todo = groups.filter((g) => g.heard < hear);
  todo.slice(0, 3).forEach(listFor);
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    if (g.heard >= hear) continue;
    check(job);
    listFor(todo[todo.indexOf(g) + 3]);
    status(`Listening to more songs by ${g.name} (${i + 1} of ${groups.length})… Your list is ready; this only sharpens it. Cancel to stop here.`);
    const list = await listFor(g);
    if (list.length && list.length < hear) g.exhausted = true;
    check(job);
    await listenToAll(list, job, { discovered: g.isNew,foundVia:"catalog" }, (r) => primaryArtist(r.artist) !== g.key);
    check(job);
    const fresh = groupFor(g.key, scorer, exclude, state.recent);
    const pinned = owner === lastSearch?.state && owner.touched;
    if (fresh) updateGroup(g, fresh, pinned);
    if (pinned) {
      // Preserve focus, open menus and the playing song while background work finishes.
      if (!g.open) {
        const row = Array.from($("resultList").children).find(el => el.dataset.key === g.key);
        const button = row?.querySelector(".moreby");
        if (button) button.textContent = moreLabel(g);
      }
    } else if (state.render) state.render(state);
    else renderResults(owner);
    updateStat();
  }
}
