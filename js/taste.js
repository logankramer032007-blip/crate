// Learning what you like: ratings, tuning sliders and feedback.
"use strict";

/* ---------- taste memory: Crate learns you over time ---------- */
// Kept on this device. Likes pull later lists toward their sound, passes push away from it, notes like
// "too slow" keep nudging those traits (fading slowly so recent ones count most), and ruled-out artists stay out.
let taste = { likes: [], passes: [], banned: [], traits: {}, liked: {} };
try { taste = { ...taste, ...(JSON.parse(localStorage.getItem("crate.taste")) || {}) }; } catch {}
// Keep one reversible observation per recording. Rebuild the small model from
// this bounded journal so changing a vote also undoes its pairwise effects.
const journalKey = "crate.learning.v1";
let journal = [], paused = false, implicit = false;
const finiteVector = (v, n) => Array.isArray(v) && v.length === n && v.every(Number.isFinite);
try {
  const saved = JSON.parse(localStorage.getItem(journalKey));
  if (saved?.version === 1) {
    paused = saved.paused === true;
    implicit = saved.implicit === true;
    for (const e of saved.events.slice(-240)) {
      try {
        const target = Array.from(fromB64(e.target));
        if (target.length && target.length <= 1024 && target.every(Number.isFinite) &&
            finiteVector(e.x,11) && e.x.every(v => Math.abs(v) <= 2) &&
            [e.at,e.base,e.position,e.y].every(Number.isFinite) && Math.abs(e.y) <= 1 &&
            [e.id,e.title,e.artist,e.session].every(v => typeof v === "string")) journal.push({...e,target});
      } catch {}
    }
  }
} catch {}
function storeJournal() {
  try {
    const events = journal.map(e => ({...e,target:toB64(Float32Array.from(e.target))}));
    localStorage.setItem(journalKey,JSON.stringify({version:1,paused,implicit,events}));
    $("learningWarning").textContent = "";
  } catch {
    $("learningWarning").textContent = "Your browser could not save these profile changes. Free some storage and retry.";
  }
}
function learnFrom(song,y,from) {
  if (paused || !from || !song || (Math.abs(y)<1 && !implicit)) return;
  const playlistMode = from === "playlist" || from.closest?.("#plResults") || (from === P.origin && P.playlistOrigin);
  const state = playlistMode ? plState : lastSearch?.state;
  const items = playlistMode ? [...(state?.shownSongs || []), ...(state?.same || [])] :
    [...(state?.groups || []).flatMap(g => shownOf(g)), ...(state?.same || [])];
  const pos = items.findIndex(x => x.s.id === song.id);
  const match = items[pos];
  if (!match?.signals || !state.target) return;
  const key = recording(song);
  const previous = journal.find(e => e.key === key);
  if (Math.abs(y) < 1 && (!implicit || tasteOf(song) || (previous && Math.abs(previous.y) >= y))) return;
  const session = state.session?.id || state.scorer?.session;
  if (!session) return;
  journal = journal.filter(e => e.key !== key);
  journal.push({key, id:song.id, artist:song.artist, title:song.title, session,
    at:Date.now(), position:pos+1, y, source:song.foundVia || "library", target:Array.from(state.target),
    x:match.signals, base:match.base});
  journal = journal.slice(-240);
  if (Math.abs(y) < 1) { storeJournal(); refreshDNA(); }
}
function refreshDNA() {
  if (!globalThis.renderDNA) return;
  const target = journal.at(-1)?.target;
  const model = target && globalThis.CrateLearning ? CrateLearning.train(journal,target) :
    {count:0,weights:Array(11).fill(0),rollback:false};
  renderDNA({events:journal,model,paused,implicit,taste,songs,
    onPause(value) {
      paused = value; storeJournal(); renderTaste();
      document.querySelectorAll(".thumbs").forEach(paintThumbs);
    },
    onImplicit(value) {
      implicit = value;
      if (!value) journal = journal.filter(e => Math.abs(e.y) === 1);
      storeJournal(); refreshDNA();
    },
    onRemove(id) {
      const song = songs.get(id) || journal.find(e => e.id === id) || taste.hidden?.find(e => e.id === id);
      if (song) tasteMark(song,null);
      else {
        taste.likes = taste.likes.filter(k => k !== id);
        taste.passes = taste.passes.filter(k => k !== id);
        saveTaste();
      }
    },
    onReset() {
      journal = []; implicit = false; storeJournal();
      taste = { likes:[],passes:[],banned:[],traits:{},liked:{},hidden:[] };
      extraLiked.search.clear(); extraLiked.playlist.clear();
      saveTaste();
      document.querySelectorAll(".thumbs").forEach(paintThumbs);
      document.querySelectorAll(".hideArtist").forEach(paintArtistBlock);
      document.querySelectorAll(".fbchecks input").forEach(el => el.checked = false);
    },
    onExport() {
      const url = URL.createObjectURL(new Blob([JSON.stringify({version:1,paused,implicit,taste,events:journal})],{type:"application/json"}));
      const a = document.createElement("a"); a.href = url; a.download = "crate-profile.json"; a.click();
      setTimeout(() => URL.revokeObjectURL(url),30000);
    }
  });
}

function saveTaste() {
  try { localStorage.setItem("crate.taste", JSON.stringify(taste)); } catch { $("learningWarning").textContent = "Your browser couldn’t save these ratings."; }
  renderTaste();
  refreshHistoryControls();
}
const tasteOf = (s) => (taste.likes.includes(s.id) ? "like" : hiddenTrack(s) ? "pass" : null);
// Songs liked outside a list's own results (deep cuts, a flowing playlist, new releases) join that list's
// "songs you liked" checklist, ticked, so the next list steers toward them too.
const extraLiked = { search: new Map(), playlist: new Map() };
function tasteMark(s, kind, from = null) {
  if (paused && from) return;
  const key = recording(s);
  taste.likes = taste.likes.filter(id => id !== s.id && (!songs.has(id) || recording(songs.get(id)) !== key));
  journal = journal.filter(e => e.id !== s.id && e.key !== key);
  if (kind && from) learnFrom(s,kind === "like" ? 1 : -1,from);
  storeJournal();
  const removed = new Set((taste.hidden || []).filter(t => t.key === key).map(t => t.id));
  taste.hidden = (taste.hidden || []).filter(t => t.key !== key);
  taste.passes = taste.passes.filter(id => id !== s.id && !removed.has(id));
  if (kind === "pass") taste.hidden.push({id:s.id, title:s.title, artist:s.artist, key});
  if (kind === "like") { taste.likes.push(s.id); taste.liked[primaryArtist(s.artist)] = artistHead(s.artist); }
  if (kind === "pass") taste.passes.push(s.id);
  if (kind !== "like" && !taste.likes.some(id => primaryArtist(songs.get(id)?.artist) === primaryArtist(s.artist))) {
    delete taste.liked[primaryArtist(s.artist)];
  }
  taste.likes = taste.likes.slice(-300); taste.passes = taste.passes.slice(-300);
  saveTaste();
  // Keep every copy of this song on the page in step (thumbs and the "songs you liked" checklist).
  document.querySelectorAll(".thumbs").forEach(paintThumbs);
  document.querySelectorAll(`.fbchecks input[value="${CSS.escape(s.id)}"]`).forEach((c) => (c.checked = kind === "like"));
  if (kind === "like") {
    const list = typeof from === "string" ? from : from?.closest?.("#plResults") ? "playlist" : "search";
    if (!shownSongsFor(list, false).some((x) => x.s.id === s.id)) {
      extraLiked[list].set(s.id, { s, key: primaryArtist(s.artist), name: artistHead(s.artist), extra: true });
      renderFeedback(list);
    }
  } else {
    for (const list of ["search", "playlist"]) if (extraLiked[list].delete(s.id)) renderFeedback(list);
  }
}
function tasteBan(key) { if (key && !taste.banned.includes(key)) { taste.banned.push(key); saveTaste(); } }
function tasteNotes(adj) {
  if (paused) return;
  if (!adj.length) return;
  for (const k of Object.keys(taste.traits)) { taste.traits[k] *= 0.8; if (Math.abs(taste.traits[k]) < 0.2) delete taste.traits[k]; }
  for (const a of adj) taste.traits[a.i] = Math.max(-2.5, Math.min(2.5, (taste.traits[a.i] || 0) + a.z * 0.5));
  saveTaste();
}
// What you've taught Crate, added to a search's description wherever the song itself doesn't already say.
function withTaste(weights) {
  if (paused) return weights;
  const w = weights.map((x) => ({ ...x })), have = new Set(w.map((x) => x.i));
  for (const [i, z] of Object.entries(taste.traits)) if (Math.abs(z) >= 0.5 && !have.has(+i)) w.push({ i: +i, z: z * 0.6 });
  return w;
}
function renderTaste() {
  refreshDNA();
  const box = $("tasteBox");
  if (!box) return;
  box.textContent = "";
  const nL = taste.likes.length, nP = taste.passes.length, nB = taste.banned.length;
  // The strongest leaning in each kind of trait ("less slow", "more guitar"), up to three.
  const seenCat = new Set();
  const lean = Object.entries(taste.traits).filter(([i, z]) => Math.abs(z) >= 0.5 && ALL_TRAITS[i]).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
    .filter(([i]) => !seenCat.has(ALL_TRAITS[i].c) && seenCat.add(ALL_TRAITS[i].c)).slice(0, 3)
    .map(([i, z]) => `${z > 0 ? "more" : "less"} ${ALL_TRAITS[i].w.replace(/^very /, "")}`);
  const p = document.createElement("span");
  p.textContent = nL || nP || nB || lean.length
    ? `Crate has learned from your ${nL} like${nL === 1 ? "" : "s"} and ${nP} pass${nP === 1 ? "" : "es"}${lean.length ? `, leaning toward ${listWords(lean)}` : ""}${nB ? `; ${nB} artist${nB === 1 ? "" : "s"} ruled out` : ""}. Ratings influence searches for similar sounds.`
    : "Like (👍) or pass on (👎) songs in your results and Crate learns your taste: ratings help shape future searches for similar sounds. It's saved on this device.";
  box.append(p);
  if (paused) p.textContent = "Personalization is paused for new searches. Ratings are disabled. Hidden songs and artists stay hidden.";
}
function paintThumbs(el) {
  const s = songs.get(el.dataset.song) || el._song;
  const v = tasteOf(s);
  el.querySelectorAll("button").forEach(b => b.disabled = paused);
  el.querySelector(".ratingState").textContent = v === "like" ? "Liked" : v === "pass" ? "Disliked" : "";
  el.querySelector("[data-t=like]").setAttribute("aria-pressed", String(v === "like"));
  el.querySelector("[data-t=pass]").setAttribute("aria-pressed", String(v === "pass"));
}
function thumbs(song) {
  const el = document.createElement("div"); el.className = "thumbs"; el.dataset.song = song.id; el._song = song;
  for (const [t, icon, label] of [["like", "👍", "I like"], ["pass", "👎", "Not for me:"]]) {
    const b = document.createElement("button"); b.dataset.t = t; b.textContent = icon; b.setAttribute("aria-label", `${label} ${song.title}`);
    b.addEventListener("click", () => tasteMark(song, tasteOf(song) === t ? null : t, el));
    el.append(b);
  }
  const state = document.createElement("span");
  state.className = "ratingState";
  state.setAttribute("role", "status");
  el.append(state);
  paintThumbs(el);
  return el;
}

/* ---------- tune it live: sliders that re-rank the list instantly ---------- */
const TUNE = [
  { k: "energy", label: "Energy", lo: "Calmer", hi: "More energy", up: ["fast and upbeat", "high-energy", "danceable", "bouncy"], down: ["very slow", "slow", "gentle and low-key", "calm and peaceful"] },
  { k: "mood", label: "Mood", lo: "Darker", hi: "Brighter", up: ["uplifting", "euphoric", "hopeful and warm", "playful and quirky"], down: ["melancholic", "dark and brooding", "heartbroken", "lonely"] },
  { k: "polish", label: "Sound", lo: "Rawer", hi: "More polished", up: ["polished and glossy", "crisp and modern", "punchy and loud"], down: ["raw and live-sounding", "warm and lo-fi like old tape", "murky and smeared"] },
  { k: "era", label: "Era", lo: "Older artists", hi: "Newer artists" },
];
for (const t of TUNE) if (t.up) { const ix = (w) => ALL_TRAITS.findIndex((x) => x.w === w); t.ui = t.up.map(ix).filter((i) => i >= 0); t.di = t.down.map(ix).filter((i) => i >= 0); }
let tuneNow = { energy: 0, mood: 0, polish: 0, era: 0 };
try { tuneNow = { ...tuneNow, ...(JSON.parse(localStorage.getItem("crate.tune")) || {}) }; } catch {}
// Start opt-in controls off, retaining earlier slider positions for reactivation.
const axisKeys = TUNE.map(t => t.k);
let ignoredAxes = new Set(axisKeys);
function activeTune() {
  return Object.fromEntries(TUNE.map(({ k }) => [k, ignoredAxes.has(k) ? 0 : tuneNow[k]]));
}
function songProfile(x) {
  if (x.prof) return x.prof;
  if (!traitVecs) return null;
  return (x.prof = profileOf(x.s.emb, traitVecs, traitStats(traitVecs)));
}
function tuneAxis(x, t, begin, mid) {
  if (t.k === "era") return begin ? Math.max(-1.5, Math.min(1.5, (begin - mid) / 15)) : 0;
  const p = songProfile(x);
  if (!p) return 0;
  const avg = (ix) => ix.reduce((a, i) => a + p[i], 0) / (ix.length || 1);
  return Math.max(-2, Math.min(2, (avg(t.ui) - avg(t.di)) / 2));
}
const medianBegin = (groups) => {
  const ys = groups.map((g) => mbCache[g.key]?.begin).filter(Boolean).sort((a, b) => a - b);
  return ys.length ? ys[Math.floor(ys.length / 2)] : 1995;
};
function tuneBonus(g, tune, scale) {
  if (!tune || !g.songs[0]) return 0;
  let b = 0;
  for (const t of TUNE) if (tune[t.k]) b += tune[t.k] * tuneAxis(g.songs[0], t, mbCache[g.key]?.begin, tune.mid ?? 1995);
  return scale * 0.5 * b;
}
// How an artist ranks: their sound match, plus every boost (genre, producer, listeners, tuning, your taste),
// minus a little for each time you've already been shown them.
function rankOf(g, desc, scale, tune = desc?.tune) {
  // These signals are correlated. A common genre, producer and audience
  // should not collectively outweigh a much closer audio match.
  const context = (g.adj || 0) + scale * ((g.producer ? 0.3 : 0) + 0.4 * (g.listeners?.strength || 0));
  return g.score + Math.min(0.65 * scale, context)
    + tuneBonus(g, tune, scale)
    - (g.isNew ? scale * 0.35 * Math.max(0, Math.min(3, (shownBefore[g.key] || 0) - (!paused && taste.liked[g.key] ? 1 : 0))) : 0);
}
// Re-rank the bigger pool of candidates a search already found, without listening to anything new.
function reRank(state, n) {
  const pool = state.pool || state.groups;
  if (!pool?.length || !state.scorer) return;
  const tune = { ...activeTune(), mid: medianBegin(pool) };
  if (state.desc) state.desc.tune = tune; else state.tune = tune;
  const r = (g) => rankOf(g, state.desc, state.scorer.scale, tune);
  const sorted = [...pool].filter(g => !taste.banned.includes(g.key) && !g.songs.some(x => hiddenTrack(x.s))).sort((a, b) => r(b) - r(a));
  const out = sorted.filter((g) => g.isNew).slice(0, n);
  for (const g of sorted) { if (out.length >= n) break; if (!g.isNew) out.push(g); }
  state.groups = out.sort((a, b) => r(b) - r(a));
}
const tuneControls = [];
function makeTunePanel(el) {
  const kind = el.dataset.kind;
  const head = document.createElement("div"); head.className = "thead";

  const hint = document.createElement("span"); hint.className = "hint"; hint.textContent = "Uncheck “No preference” to adjust a slider.";
  const reset = document.createElement("button"); reset.className = "linkish"; reset.textContent = "Reset";
  head.append(hint, reset); el.prepend(head);
  for (const t of TUNE) {
    const wrap = document.createElement("div");
    const id = `tune-${kind}-${t.k}`;
    const lab = document.createElement("label"); lab.htmlFor = id; lab.textContent = t.label;
    const inp = document.createElement("input"); inp.type = "range"; inp.id = id; inp.min = "-100"; inp.max = "100"; inp.step = "1"; inp.dataset.k = t.k;
    const axis = document.createElement("div"); axis.className = "axis";
    const skip = document.createElement("label"); skip.className = "skip";
    const box = document.createElement("input"); box.type = "checkbox"; box.defaultChecked = true; box.autocomplete = "off"; inp.disabled = true;
    box.setAttribute("aria-label", `No preference for ${t.label}`);
    skip.append(box, "No preference");
    axis.append(lab, skip);
    box.addEventListener("change", () => {
      if (box.checked) ignoredAxes.add(t.k); else ignoredAxes.delete(t.k);
      tuneChanged(kind);
    });
    const ends = document.createElement("div"); ends.className = "ends";
    const a = document.createElement("span"); a.textContent = t.lo; const b = document.createElement("span"); b.textContent = t.hi;
    const value = document.createElement("output");
    value.htmlFor.add(id);
    axis.insertBefore(value, skip);
    ends.append(a, b); wrap.append(axis, inp, ends); el.append(wrap);
    tuneControls.push({ t, inp, box, value });
    inp.addEventListener("input", () => { tuneNow[t.k] = +inp.value / 50; tuneChanged(kind); });
  }
  reset.addEventListener("click", () => {
    setUnderMax(Infinity);
    ignoredAxes = new Set(axisKeys);
    for (const t of TUNE) tuneNow[t.k] = 0;
    tuneChanged(kind);
  });
}
function syncTuneControls() {
  for (const { t, inp, box, value } of tuneControls) {
    box.checked = inp.disabled = ignoredAxes.has(t.k);
    inp.value = String(Math.round(tuneNow[t.k] * 50));
    inp.style.setProperty("--fill", (Number(inp.value) + 100) / 2 + "%");
    value.textContent = box.checked ? "Off" : +inp.value === 0 ? "Balanced" :
      `${+inp.value < 0 ? t.lo : t.hi} · ${Math.abs(inp.value)}%`;
    inp.setAttribute("aria-valuetext", value.textContent);
  }
}
let tuneTimer = null;
function tuneChanged(kind) {
  try {
    localStorage.setItem("crate.tune", JSON.stringify(tuneNow));
  } catch {}
  syncTuneControls();
  summarizeTune();
  clearTimeout(tuneTimer);
  if (!(kind === "search" ? lastSearch?.state?.groups?.length : plState?.groups?.length)) return;
  tuneTimer = setTimeout(async () => {
    if (!traitVecs) { try { await getTraitVecs(); } catch {} }
    if (kind === "search" && lastSearch?.state?.groups?.length) { reRank(lastSearch.state, DISCOVER_N); renderResults(lastSearch.state); }
    if (kind === "playlist" && plState?.groups?.length) { reRank(plState, PL_SHOW); renderPlaylistResults(plState); }
  }, 120);
}
document.querySelectorAll(".tune").forEach(makeTunePanel);
syncTuneControls();

/* ---------- feedback: tell Crate what was off, tick what you liked, then get a new list or more of the same ---------- */
const FB = {
  search: { box: "fbS", text: "fbTextS", checks: "fbChecksS", status: "findStatus" },
  playlist: { box: "fbP", text: "fbTextP", checks: "fbChecksP", status: "plStatus" },
};
// The songs a list showed, for the "songs you liked" checklist.
function shownSongsFor(kind, withExtras = true) {
  let list = [];
  if (kind === "search") {
    const st = lastSearch?.state;
    list = st ? st.groups.flatMap((g) => shownOf(g).map((x) => ({ s: x.s, key: g.key, name: g.name }))) : [];
  } else if (plState) {
    list = [...(plState.shownSongs || []), ...(plState.same || [])].map((x) => ({ s: x.s, key: primaryArtist(x.s.artist), name: x.s.artist }));
  }
  if (!withExtras) return list;
  const ids = new Set(list.map((x) => x.s.id));
  return [...list, ...[...extraLiked[kind].values()].filter((x) => !ids.has(x.s.id))];
}
function renderFeedback(kind) {
  const f = FB[kind];
  const box = $(f.box);
  const items = shownSongsFor(kind);
  box.classList.toggle("hidden", !items.length);
  const list = $(f.checks);
  const was = new Set([...list.querySelectorAll("input:checked")].map((c) => c.value));
  list.textContent = "";
  items.forEach((x, i) => {
    const id = `${f.checks}-${i}`;
    const row = document.createElement("label"); row.className = "fbrow"; row.htmlFor = id;
    const cb = document.createElement("input"); cb.type = "checkbox"; cb.id = id; cb.value = x.s.id; cb.checked = was.has(x.s.id) || tasteOf(x.s) === "like";
    cb.addEventListener("change", () => tasteMark(x.s, cb.checked ? "like" : null, kind)); // a tick is a like Crate remembers
    const t = document.createElement("span"); t.textContent = `${x.s.title} — ${x.s.artist}${x.extra ? " (liked outside this list)" : ""}`;
    row.append(cb, t); list.append(row);
  });
}
document.querySelectorAll("[data-fbskip]").forEach((b) => b.addEventListener("click", () => {
  const f = FB[b.dataset.fbskip];
  $(f.text).value = "";
  if (b.dataset.fbskip === "playlist") saveDraft();
  $(f.box).querySelectorAll("input[type=checkbox]").forEach((c) => (c.checked = false));
  $(f.box).classList.add("skipped");
}));
document.querySelectorAll("[data-fbshow]").forEach((b) => b.addEventListener("click", () => $(FB[b.dataset.fbshow].box).classList.remove("skipped")));

// Everyday words for sounds -> the traits Crate listens for.
const FEEL_WORDS = [
  [/\b(rap|rapping|rapper|rappers|bars|hip.?hop)\b/, ["rapping", "hip hop", "trap", "boom-bap", "cloud rap"]],
  [/\btrap\b/, ["trap", "rattling trap hi-hats"]],
  [/\b(slow|sluggish|draggy|drags)\b/, ["slow", "very slow", "gentle and low-key"]],
  [/\b(fast|upbeat|energetic|hype|high energy|danceable|dancey)\b/, ["fast and upbeat", "high-energy", "danceable"]],
  [/\b(sad|depressing|melancholy|melancholic|gloomy|mopey)\b/, ["melancholic", "heartbroken", "lonely"]],
  [/\b(happy|cheerful|bubbly|upbeat mood|positive)\b/, ["uplifting", "playful and quirky", "hopeful and warm"]],
  [/\b(dark|moody|creepy|eerie)\b/, ["dark and brooding", "eerie and haunting"]],
  [/\b(chill|mellow|calm|relaxing|soft|quiet|gentle|sleepy)\b/, ["calm and peaceful", "laid-back and carefree", "gentle and low-key"]],
  [/\b(aggressive|angry|harsh|abrasive|intense)\b/, ["angry and aggressive", "raw shouted vocals"]],
  [/\b(loud|heavy|noisy)\b/, ["punchy and loud", "fuzzy distorted guitars", "metal"]],
  [/\b(scream|screaming|screamo|yelling|shouting)\b/, ["raw shouted vocals"]],
  [/\b(electronic|edm|techno|house|synthy|synths?|electro)\b/, ["electronic dance music", "house", "techno", "synth-pop", "warm analog synths"]],
  [/\b(auto.?tune|autotuned)\b/, ["auto-tuned vocals"]],
  [/\b(rock|guitar.?heavy)\b/, ["indie rock", "alternative rock", "classic rock"]],
  [/\b(guitars?)\b/, ["fuzzy distorted guitars", "clean jangly guitars", "twinkly guitar arpeggios", "acoustic guitar"]],
  [/\bacoustic\b/, ["acoustic guitar", "folk", "singer-songwriter"]],
  [/\b(country|twangy|twang)\b/, ["country", "banjo"]],
  [/\b(r&b|rnb|r and b)\b/, ["alternative R&B", "soulful R&B singing", "neo-soul"]],
  [/\b(pop|poppy)\b/, ["pop", "synth-pop", "polished and glossy"]],
  [/\b(emo)\b/, ["emo", "midwest emo"]],
  [/\b(lo.?fi|lofi)\b/, ["warm and lo-fi like old tape", "lo-fi hip hop"]],
  [/\b(old|dated|oldies)\b/, ["classic rock", "classic soul", "dusty with vinyl crackle"]],
  [/\b(polished|overproduced|glossy|radio)\b/, ["polished and glossy"]],
  [/\b(female|girl|women)\b.*\bvocals?\b|\bfemale singers?\b/, ["soft female vocals", "powerful female vocals"]],
  [/\b(male|guy|men)\b.*\bvocals?\b|\bmale singers?\b/, ["soft male vocals", "a deep male voice"]],
  [/\b(instrumental|no vocals|no singing)\b/, ["no vocals at all"]],
  [/\b(808s?|bass.?heavy|bassy)\b/, ["deep 808 bass", "a heavy bass riff"]],
  [/\b(drum machine|beats)\b/, ["a drum machine", "electronic dance music"]],
];
function traitsForWords(clause) {
  const want = new Set();
  for (const [re, ws] of FEEL_WORDS) if (re.test(clause)) ws.forEach((w) => want.add(w));
  // Any trait named outright ("jazz", "piano", "shoegaze", "reggae").
  for (const t of ALL_TRAITS) {
    const words = t.w.toLowerCase().split(/[^a-z&-]+/).filter((x) => x.length > 3 && !/^(with|like|and|vocals|music|sound|songs?)$/.test(x));
    if (words.length && words.every((x) => new RegExp(`\\b${x.replace(/[-&]/g, "\\$&")}\\b`).test(clause))) want.add(t.w);
  }
  return [...want].map((w) => ALL_TRAITS.findIndex((t) => t.w === w)).filter((i) => i >= 0);
}
// Turn plain-language notes ("too slow", "too much rap", "too mainstream", "no Garbage") into changes.
// Only act on clear preferences. Neutral artist mentions should never create bans.
const NEG = /\b(too|less|fewer|avoid|skip|hate[ds]?|dislike[ds]?|without|remove|stop|no(?!t)|not a fan|never|don'?t|didn'?t|wasn'?t|not (?:really )?(?:into|liking|enjoying|loving))\b/;
const POS = /\b(love[ds]?|like[ds]?|enjoy(ed)?|great|favorite|favourite|perfect|keep|amazing|excellent|not enough|needs? more|need more|wanted more|want more|more|lacked|lacking|missing|wish|should have|needed)\b/;
async function readFeedback(text, shown) {
  const out = { prefer: new Set(), adj: [], fanMax: undefined, ban: new Set(), notes: [], unused: [] };
  const clauses = String(text || "").toLowerCase().split(/[.,;!?\n]+|\band\b|\bbut\b|\balso\b/).map((c) => c.trim()).filter((c) => c.length > 1);
  if (!clauses.length) return out;
  const fanVals = shown.map((x) => fans[x.key]).filter((n) => n >= 0).sort((a, b) => a - b);
  const median = fanVals.length ? fanVals[Math.floor(fanVals.length / 2)] : null;
  for (const c of clauses) {
    const negative = NEG.test(c);
    const positive = !negative && POS.test(c);
    // Size of the artists.
    if (/(too|very|so) (mainstream|popular|famous|well.known|basic|big|commercial)|more (underground|obscure|niche|unknown)|less (popular|mainstream|famous)|smaller artists|heard (of )?(all|them|these) (before|already)/.test(c)) {
      const base = Number.isFinite(underMax) ? underMax : (median || 2e5);
      out.fanMax = Math.max(1000, nice(Math.min(base, median || base) / 3));
      out.notes.push(`smaller artists (under ${out.fanMax.toLocaleString()} fans)`);
      continue;
    }
    if (/(too|very|so) (underground|obscure|niche|unknown|small)|more (popular|mainstream|well.known|famous)|bigger artists/.test(c)) {
      out.fanMax = Number.isFinite(underMax) ? underMax * 10 : Infinity;
      if (out.fanMax > 1e7) out.fanMax = Infinity;
      out.notes.push(Number.isFinite(out.fanMax) ? `bigger artists (up to ${out.fanMax.toLocaleString()} fans)` : "artists of any size");
      continue;
    }
    // Artists named in the note.
    const named = [...new Map(shown.map(x => [x.key, x])).values()]
      .filter(x => x.key.length > 2 && (" " + norm(c) + " ").includes(" " + x.key + " "));
    if (named.length && (negative || positive)) {
      for (const x of named) {
        if (negative) out.ban.add(x.key);
        else out.prefer.add(x.key);
        out.notes.push(negative ? `no more ${x.name}` : `more like ${x.name}`);
      }
      continue;
    }
    if (!positive && !negative) { out.unused.push(c); continue; }
    const sign = positive ? 1 : -1;
    let idx = traitsForWords(c);
    if (!idx.length) {
      // Unusual wording: fall back to the listening AI, but only when it's very sure.
      const phrase = c.replace(/\b(too|much|many|not enough|enough|needs?|wanted|want|more|less|fewer|no|not|don'?t|didn'?t|the|songs?|a lot of|lots? of|very|so|really|kind of|kinda|i|it|was|were|is|are)\b/g, " ").replace(/\s+/g, " ").trim();
      if (phrase.length > 2) {
        try {
          const emb = await textVector(phrase);
          const vecs = await getTraitVecs();
          const sims = vecs.map((v) => dot(v, emb));
          const mean = sims.reduce((a, b) => a + b, 0) / sims.length;
          const sd = Math.sqrt(sims.reduce((a, b) => a + (b - mean) ** 2, 0) / sims.length) || 1;
          const best = sims.map((x, i) => ({ i, z: (x - mean) / sd })).sort((a, b) => b.z - a.z)[0];
          if (best.z > 3) idx = [best.i];
        } catch (e) { if (isCancel(e)) throw e; }
      }
    }
    if (!idx.length) { out.unused.push(c); continue; }
    const picked = new Set();
    for (const i of idx) {
      const t = ALL_TRAITS[i];
      out.adj.push({ i, z: 2.5 * sign });
      picked.add(t.w);
      // "Too slow" also means "faster": nudge toward the opposite trait when there is one.
      if (sign < 0) for (const [a, b] of OPPOSITES) { const other = a === t.w ? b : b === t.w ? a : null; const j = other ? ALL_TRAITS.findIndex((x) => x.w === other) : -1; if (j >= 0 && !idx.includes(j)) out.adj.push({ i: j, z: 1.5 }); }
    }
    out.notes.push(`${sign < 0 ? "less" : "more"} ${[...picked][0]}`);
  }
  return out;
}
function applyAdj(weights, adj) {
  const w = weights.map((x) => ({ ...x }));
  for (const a of adj) { const e = w.find((x) => x.i === a.i); if (e) e.z = a.z; else w.push({ ...a }); }
  return w;
}

let fbBusy = false;
async function runFeedback(kind) {
  const st = kind === "search" ? lastSearch?.state : plState;
  if (!st || !st.groups || fbBusy || (plBusy && !plJob)) return;
  const f = FB[kind];
  // If the list is still listening to extra songs, stop that and go; if it's still searching, wait.
  const running = finding ? findJob : plBusy ? plJob : null;
  if (running) {
    if (!running.shown) { $(f.status).textContent = "Wait for this search to show its results first."; return; }
    running.cancelled = true; resetAudioWorker();
    for (let i = 0; i < 50 && (finding || plBusy); i++) await sleep(200);
  }
  const job = { cancelled: false };
  if (kind === "search") { findJob = job; finding = true; $("cancelFind").classList.remove("hidden"); }
  else { plJob = job; plBusy = true; $("plCancel").classList.remove("hidden"); }
  fbBusy = true; statusTarget = f.status;
  const K = kind === "search" ? "S" : "P";
  startProgress(f.status, "newlist", { bar: "fbBar" + K, msg: "fbMsg" + K });
  $(f.box).querySelectorAll("button").forEach((b) => (b.disabled = true));
  const say = (m, err) => { const el = $(f.status); el.textContent = m; el.classList.toggle("err", !!err); $("fbMsg" + K).textContent = m; progressFrom(f.status, m); };
  try {
    if (!phoneMode) await warmUp();
    const shown = shownSongsFor(kind);
    const checked = new Set([...$(f.box).querySelectorAll("input[type=checkbox]:checked")].map((c) => c.value));
    const liked = shown.filter((x) => checked.has(x.s.id));
    const disliked = shown.filter(x => tasteOf(x.s) === "pass");
    say("Reading your notes…");
    const fb = await readFeedback($(f.text).value, shown);
    check(job);
    // Remember it all for next time: the likes, the notes, and any artist ruled out.
    for (const x of liked) if (tasteOf(x.s) !== "like") tasteMark(x.s, "like", kind);
    fb.ban.forEach(tasteBan);
    tasteNotes(fb.adj);
    // Feedback applies to this list without opting the user into a slider.
    const lvl = fb.fanMax === undefined ? levelNow() : levelFor(fb.fanMax);
    st.lvl = lvl;
    // Never repeat what was just shown, or an artist the notes ruled out.
    st.skip = st.skip || new Set();
    shown.forEach((x) => st.skip.add(x.key));
    fb.ban.forEach((k) => st.skip.add(k));
    const vecs = await getTraitVecs();
    const base = st.desc || { vecs, weights: [], tags: [], year: null };
    const focus = (base.focus || []).filter(i => !fb.adj.some(a => a.i === i && a.z < 0));
    const desc = { ...base, focus, textEmb: focus.length === (base.focus || []).length ? base.textEmb : null, vecs, weights: applyAdj(base.weights || [], fb.adj), avoid: disliked.map((x) => x.s.emb) };
    st.desc = desc;
    // Where to aim.
    const preferred = shown.filter(x => fb.prefer.has(x.key) && !fb.ban.has(x.key) && !checked.has(x.s.id));
    const anchors = [...liked, ...preferred];
    const likedEmb = anchors.map(x => x.s.emb);
    let target = st.target;
    const mix = (a, b, wa) => { const v = a.map((x, i) => wa * x + (1 - wa) * b[i]); const n = Math.hypot(...v) || 1; return v.map((x) => x / n); };
    // Each new list keeps going the way the last one was heading. Ticked songs pull it hard toward what you
    // like. Showing a recommendation is not evidence that the listener liked it.
    let dirArtists = [];
    if (likedEmb.length) {
      target = mix(st.target, average(likedEmb), 0.45);
      st.liked = [...(st.liked || []), ...likedEmb].slice(-24);
      dirArtists = [...new Map(anchors.map((x) => [x.key, x.name])).values()].slice(0, 4);
    } else {
      const lead = shown.filter(x => !blocked(x.s)).slice(0, 6);
      dirArtists = [...new Map(lead.map((x) => [x.key, x.name])).values()].slice(0, 2);
    }
    st.target = target;
    if (dirArtists.length) {
      await discoverFrom(dirArtists, job, lvl, 6, 1); check(job);
      if (liked.length) {
        const more = await discoverByListeners(dirArtists, job, lvl, 6); check(job);
        desc.listeners = new Map([...(desc.listeners || []), ...more]);
      }
    }
    const n = kind === "search" ? DISCOVER_N : PL_SHOW;
    const allLiked = st.liked || [];
    const seedT = kind === "search" && st.targets ? st.targets : [target];
    const targets = kind === "playlist" ? [...st.targets, ...allLiked] : allLiked.length || st.targets ? Object.assign([...seedT, ...allLiked], { w: st.targets?.w, k: st.targets?.k }) : null;
    const distribute = kind === "search" && st.blend === "each";
    const r = await pickArtists(target, st.exclude, st.seedKeys, lvl, desc, st.skip, distribute ? n + 8 : n, targets, job);
    if (distribute) r.groups = shareOut(r.groups, st.seedIds, n);
    check(job);
    if (!r.groups.length) throw new Error("Crate has run out of new artists for this. Try a new search, or loosen the underground setting.");
    st.groups = r.groups; st.scorer = r.scorer; st.pool = r.pool;
    Object.assign(st, {recent:r.recent, batch:null, touched:false});
    if (kind === "search") renderResults(st); else { st.same = []; beginList(st, "Refined picks"); renderPlaylistResults(st); }
    $(f.text).value = "";
    extraLiked[kind].clear();
    renderFeedback(kind);
    job.shown = true;
    await deepen(st, job, kind === "search" ? DISCOVER_HEAR : 4);
    if (kind === "playlist") renderPlaylistResults(st);
    else await deepenTop(st, job);
    renderFeedback(kind);
    const what = [
      ...fb.notes,
      liked.length ? `closer to the ${liked.length} song${liked.length === 1 ? "" : "s"} you liked` : "",
      disliked.length ? "away from songs you disliked" : "",
    ].filter(Boolean);
    endProgress(true);
    say(`A new list: ${r.groups.length} artists you haven't been shown yet${what.length ? `, steered toward ${listWords(what)}` : ""}.${fb.unused.length ? ` Crate couldn't turn "${fb.unused.join('", "')}" into a sound to change. Try words like slower, less rap, more guitar, or too mainstream.` : ""}`);
  } catch (e) {
    if (isCancel(e) || job.cancelled) say(job.shown ? "Stopped. Showing what Crate found so far." : "Cancelled.");
    else say(e.message, true);
  } finally {
    fbBusy = false; statusTarget = "findStatus"; endProgress(false);
    if (kind === "search") { if (findJob === job) { finding = false; $("cancelFind").classList.add("hidden"); } }
    else if (plJob === job) { plJob = null; plBusy = false; $("plCancel").classList.add("hidden"); }
    $(f.box).querySelectorAll("button").forEach((b) => (b.disabled = false));
  }
}
document.querySelectorAll("[data-fbgo]").forEach((b) => b.addEventListener("click", () => runFeedback(b.dataset.kind)));
