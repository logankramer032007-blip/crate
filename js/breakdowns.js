// Describing how a song sounds, in traits and in words.
"use strict";

/* ---------- song breakdowns: a detailed read of each song you add, used to steer the matches ---------- */
// Each entry: p = what the listening AI (CLAP) is asked about, w = how it reads in the write-up.
const VOCAB = {
  mood: [
    ["melancholic sad music", "melancholic"], ["happy joyful uplifting music", "uplifting"], ["dreamy hazy music", "dreamy and hazy"],
    ["dark moody brooding music", "dark and brooding"], ["nostalgic bittersweet music", "nostalgic and bittersweet"],
    ["romantic sensual music", "romantic and sensual"], ["angry aggressive music", "angry and aggressive"],
    ["calm peaceful relaxing music", "calm and peaceful"], ["anxious tense music", "tense and restless"],
    ["playful quirky fun music", "playful and quirky"], ["hopeful warm music", "hopeful and warm"],
    ["lonely isolated music", "lonely"], ["confident swaggering music", "swaggering and confident"],
    ["euphoric ecstatic music", "euphoric"], ["eerie haunting music", "eerie and haunting"],
    ["laid-back carefree music", "laid-back and carefree"], ["heartbroken emotional music", "heartbroken"],
    ["epic triumphant music", "epic and triumphant"], ["psychedelic trippy music", "trippy and psychedelic"],
    ["gritty rebellious music", "gritty and rebellious"],
  ],
  energy: [
    ["very slow tempo music", "very slow"], ["slow tempo music", "slow"], ["mid-tempo groove", "mid-tempo"],
    ["fast upbeat tempo music", "fast and upbeat"], ["very high energy intense music", "high-energy"],
    ["low energy gentle music", "gentle and low-key"], ["danceable groovy rhythm", "danceable"],
    ["building crescendo that grows in intensity", "slow-building"], ["bouncy swinging rhythm", "bouncy"],
  ],
  style: [
    ["indie rock", "indie rock"], ["alternative rock", "alternative rock"], ["grunge", "grunge"], ["punk rock", "punk"],
    ["pop punk", "pop punk"], ["classic rock", "classic rock"], ["psychedelic rock", "psychedelic rock"],
    ["shoegaze", "shoegaze"], ["dream pop", "dream pop"], ["post-rock", "post-rock"], ["math rock", "math rock"],
    ["midwest emo", "midwest emo"], ["emo", "emo"], ["metal", "metal"], ["folk", "folk"], ["indie folk", "indie folk"],
    ["country", "country"], ["singer-songwriter", "singer-songwriter"], ["soft rock", "soft rock"],
    ["alternative R&B", "alternative R&B"], ["neo soul", "neo-soul"], ["classic soul", "classic soul"], ["funk", "funk"],
    ["hip hop", "hip hop"], ["trap", "trap"], ["boom bap hip hop", "boom-bap"], ["cloud rap", "cloud rap"],
    ["pop", "pop"], ["synth pop", "synth-pop"], ["bedroom pop", "bedroom pop"], ["hyperpop", "hyperpop"],
    ["electronic dance music", "electronic dance music"], ["house music", "house"], ["techno", "techno"],
    ["drum and bass", "drum and bass"], ["ambient", "ambient"], ["lo-fi hip hop", "lo-fi hip hop"], ["jazz", "jazz"],
    ["reggae", "reggae"], ["ska punk", "ska punk"], ["surf rock", "surf rock"], ["latin music", "Latin"],
    ["k-pop", "K-pop"], ["afrobeats", "Afrobeats"], ["gospel", "gospel"], ["blues", "blues"],
    ["classical orchestral music", "orchestral"], ["stoner rock", "stoner rock"], ["garage rock", "garage rock"],
  ],
  vocals: [
    ["breathy whispered vocals", "breathy whispered vocals"], ["soulful R&B vocals", "soulful R&B singing"],
    ["airy falsetto vocals", "airy falsetto"], ["raw shouted vocals", "raw shouted vocals"], ["soft female vocals", "soft female vocals"],
    ["powerful female vocals", "powerful female vocals"], ["soft male vocals", "soft male vocals"], ["deep male vocals", "a deep male voice"],
    ["layered vocal harmonies", "stacked vocal harmonies"], ["rapping", "rapping"], ["auto-tuned vocals", "auto-tuned vocals"],
    ["laid-back drawling vocals", "a laid-back drawl"], ["nasal snarling vocals", "a nasal snarl"],
    ["instrumental music with no vocals", "no vocals at all"],
  ],
  instruments: [
    ["distorted fuzzy electric guitars", "fuzzy distorted guitars"], ["clean jangly electric guitars", "clean jangly guitars"],
    ["twinkly arpeggiated guitars", "twinkly guitar arpeggios"], ["acoustic guitar", "acoustic guitar"],
    ["heavy bass guitar riff", "a heavy bass riff"], ["deep 808 bass", "deep 808 bass"], ["piano", "piano"],
    ["electric piano rhodes", "Rhodes electric piano"], ["warm analog synths", "warm analog synths"],
    ["string section violins", "strings"], ["brass horns", "horns"], ["saxophone", "saxophone"],
    ["live rock drums", "live drums"], ["trap hi-hats", "rattling trap hi-hats"], ["drum machine", "a drum machine"],
    ["organ", "organ"], ["banjo", "banjo"], ["sampled soul loops", "sampled soul loops"],
  ],
  production: [
    ["reverb-drenched atmospheric production", "reverb-soaked and atmospheric"], ["sparse minimal arrangement", "sparse and minimal"],
    ["warm lo-fi tape sound", "warm and lo-fi like old tape"], ["polished glossy radio production", "polished and glossy"],
    ["wall of sound dense layers", "a dense wall of sound"], ["raw live garage recording", "raw and live-sounding"],
    ["crisp modern production", "crisp and modern"], ["muddy murky mix", "murky and smeared"],
    ["heavily compressed punchy loud mix", "punchy and loud"], ["spacious open mix", "open and spacious"],
    ["vinyl crackle", "dusty with vinyl crackle"], ["glitchy chopped electronic production", "glitchy and chopped-up"],
  ],
  setting: [
    ["music for a late night drive", "a late-night drive"], ["summer beach day music", "a summer day at the beach"],
    ["rainy day music", "a rainy afternoon"], ["party music", "a party"], ["road trip music", "a road trip"],
    ["music for being alone with your thoughts", "being alone with your thoughts"], ["workout gym music", "a workout"],
    ["music for falling asleep", "winding down to sleep"], ["skateboarding music", "skating around town"],
    ["chill hangout with friends music", "hanging out with friends"], ["heartbreak breakup music", "getting over a breakup"],
    ["music for studying and focus", "studying or focusing"], ["sunset music", "sunset"], ["smoky bar music", "a smoky bar"],
  ],
};
const CATS = Object.keys(VOCAB);
const ALL_TRAITS = CATS.flatMap((c) => VOCAB[c].map(([p, w]) => ({ c, p, w })));
const VOCAB_VERSION = "v1." + ALL_TRAITS.length;
let traitVecs = null;
let pendingTraits = null;
function getTraitVecs() {
  if (!pendingTraits) pendingTraits = loadTraitVecs().then(projectLibrary).finally(() => { pendingTraits = null; });
  return pendingTraits;
}
async function loadTraitVecs() {
  if (traitVecs) return traitVecs;
  if (phoneMode) {
    // The same vocabulary, tokenizer and quantized CLAP text encoder as
    // worker.js. Static vectors avoid a second ONNX model on phones.
    const res = await fetch("phone-traits.json");
    if (!res.ok) throw new Error("Could not load musical qualities. Check your connection.");
    const {prompts,vecs} = await res.json();
    if (vecs.length !== ALL_TRAITS.length || ALL_TRAITS.some((t,i) => prompts[i] !== t.p))
      throw new Error("Musical qualities changed. Reload Crate.");
    const vectors = vecs.map(fromB64);
    if (!vectors.every(v => v.length === 512 && v.every(Number.isFinite)))
      throw new Error("Could not read musical qualities. Reload Crate.");
    return traitVecs = vectors;
  }
  try {
    const saved = JSON.parse(localStorage.getItem("crate.traits") || "null");
    if (saved && saved.v === VOCAB_VERSION) return (traitVecs = saved.vecs.map(fromB64));
  } catch {}
  const out = [];
  for (let i = 0; i < ALL_TRAITS.length; i += 24) {
    out.push(...(await ask("texts", { texts: ALL_TRAITS.slice(i, i + 24).map((t) => t.p) })));
  }
  traitVecs = out;
  try { localStorage.setItem("crate.traits", JSON.stringify({ v: VOCAB_VERSION, vecs: out.map(toB64) })); } catch {}
  return traitVecs;
}
// How strongly each song shows each trait, compared with every song Crate knows.
// Recomputed automatically whenever the library changes.
let traitStatsCache = null;
function traitStats(vecs) {
  if (traitStatsCache && traitStatsCache.at === libVersion && traitStatsCache.vecs === vecs) return traitStatsCache.stats;
  const rows = Array.from(songs.values(), s => traitProjection(s.emb, vecs));
  const stats = vecs.map((_, i) => {
    const {m, sd} = spread(rows.map(row => row[i]));
    return {mean:m, sd};
  });
  traitStatsCache = { at: libVersion, vecs, stats };
  return stats;
}
// Two views mixed: how this song compares with every other song on a trait, and which traits in a
// category (say, which style) fit this song best. Either alone gets fooled; together they're steadier.
const CAT_IDX = CATS.map((c) => ALL_TRAITS.map((t, i) => i).filter((i) => ALL_TRAITS[i].c === c));
// Embeddings are replaced when reanalyzed. Cache only the raw projections,
// never their normalization, which changes as more music arrives.
const projections = new WeakMap();
function traitProjection(emb, vecs) {
  const hit = projections.get(emb);
  if (hit?.vecs === vecs) return hit.raw;
  const raw = Float64Array.from(vecs, tv => dot(emb, tv));
  projections.set(emb, {vecs, raw});
  return raw;
}
// Work out missing projections in short turns, so a big library doesn't freeze the page. traitStats then reads them.
const breathe = () => new Promise((done) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); done(); }; c.port2.postMessage(0); });
async function projectLibrary(vecs) {
  let until = performance.now() + 12;
  for (const s of songs.values()) {
    if (projections.get(s.emb)?.vecs === vecs) continue;
    traitProjection(s.emb, vecs);
    if (performance.now() > until) { await breathe(); until = performance.now() + 12; }
  }
  return vecs;
}
function profileOf(emb, vecs, stats) {
  const raw = traitProjection(emb, vecs);
  const out = new Array(raw.length);
  for (const idx of CAT_IDX) {
    const r = idx.map((i) => raw[i]);
    const m = r.reduce((a, b) => a + b, 0) / r.length;
    const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / r.length) || 1;
    for (const i of idx) out[i] = 0.6 * ((raw[i] - stats[i].mean) / stats[i].sd) + 0.4 * ((raw[i] - m) / sd);
  }
  return out;
}

// Lists read naturally even when an item already has "and" in it ("dreamy and hazy").
const listWords = (a) => {
  if (a.length <= 1) return a[0] || "";
  const glue = a.some((x) => / and /.test(x)) ? ", plus " : " and ";
  return a.length === 2 ? `${a[0]}${glue}${a[1]}` : `${a.slice(0, -1).join(", ")}${glue}${a.at(-1)}`;
};
const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
// Traits that can't both describe one song: once one is picked, its opposite is skipped.
const OPPOSITES = [
  ["melancholic", "uplifting"], ["melancholic", "euphoric"], ["dark and brooding", "uplifting"], ["dark and brooding", "playful and quirky"],
  ["calm and peaceful", "angry and aggressive"], ["calm and peaceful", "tense and restless"], ["laid-back and carefree", "tense and restless"],
  ["laid-back and carefree", "angry and aggressive"], ["lonely", "euphoric"], ["heartbroken", "euphoric"], ["heartbroken", "hopeful and warm"],
  ["heartbroken", "playful and quirky"], ["calm and peaceful", "epic and triumphant"],
  ["sparse and minimal", "a dense wall of sound"], ["warm and lo-fi like old tape", "polished and glossy"], ["warm and lo-fi like old tape", "crisp and modern"],
  ["raw and live-sounding", "polished and glossy"], ["murky and smeared", "crisp and modern"], ["punchy and loud", "open and spacious"],
  ["sparse and minimal", "punchy and loud"],
  ["soft female vocals", "powerful female vocals"], ["soft male vocals", "a deep male voice"], ["soft male vocals", "raw shouted vocals"],
  ["breathy whispered vocals", "raw shouted vocals"], ["fuzzy distorted guitars", "clean jangly guitars"],
  ["a summer day at the beach", "a rainy afternoon"], ["a party", "winding down to sleep"], ["a workout", "winding down to sleep"],
  ["a party", "being alone with your thoughts"], ["a workout", "studying or focusing"],
];
const clashes = (a, b) => OPPOSITES.some(([x, y]) => (x === a && y === b) || (x === b && y === a));
// Pick the clearest traits in a category: well above average, never contradicting each other.
function strongest(profile, cat, max = 3, min = 1, cut = 0.6, banned = []) {
  const items = ALL_TRAITS.map((t, i) => ({ ...t, i, z: profile[i] })).filter((t) => t.c === cat && !banned.includes(t.w)).sort((a, b) => b.z - a.z);
  const out = [];
  for (const t of items) {
    if (out.length >= max) break;
    if (out.length >= min && t.z < cut) break;
    if (out.some((o) => clashes(o.w, t.w))) continue;
    if (t.w === "no vocals at all" && out.length) continue;
    out.push(t);
    if (t.w === "no vocals at all") break;
  }
  return out;
}
function composeBreakdown(s, profile, m, tags = []) {
  const mood = strongest(profile, "mood", 3), style = strongest(profile, "style", 3);
  const genres = nameTags(tags, 4);
  // The measured tempo and volume outrank the AI's guesses where they disagree.
  const slowWords = ["very slow", "slow", "gentle and low-key"], fastWords = ["fast and upbeat", "high-energy", "danceable", "bouncy"];
  const energy = strongest(profile, "energy", 1, 1, 0.6, m?.bpm >= 120 ? [...slowWords, ...(m.bpm >= 125 ? ["mid-tempo"] : [])] : m?.bpm && m.bpm < 90 ? fastWords : []);
  const vox = strongest(profile, "vocals", 2), inst = strongest(profile, "instruments", 3);
  const prod = strongest(profile, "production", 2, 1, 0.6, m && m.loud < -14 ? ["punchy and loud"] : m && m.loud > -9 ? ["open and spacious", "sparse and minimal"] : []);
  const set = strongest(profile, "setting", 2);
  const noVox = vox[0]?.w === "no vocals at all";
  const tempoWord = m?.bpm ? `${m.bpm < 80 ? "unhurried" : m.bpm < 105 ? "easy-rolling" : m.bpm < 130 ? "steady, driving" : "quick"} pace of about ${m.bpm} BPM` : `${energy[0].w} pace`;
  const loudWord = !m ? "" : m.loud > -9 ? "It's mastered loud and dense, hitting hard the whole way through" : m.loud > -14 ? "It sits at a comfortable, full volume" : "It's mixed quiet and roomy, leaving lots of space";
  const swingWord = !m ? "" : m.swing > 16 ? ", with big swings between quiet and loud moments." : m.swing < 9 ? ", staying level rather than building and dropping." : ", with some natural rise and fall.";
  const sections = [
    ["Overview", `"${s.title}" by ${s.artist}${s.year && s.genre ? `, a ${s.year} release filed under ${s.genre},` : s.year ? `, released in ${s.year},` : s.genre ? `, filed under ${s.genre},` : ""} ${genres.length ? `sits in ${listWords(genres)} territory (genre tags from MusicBrainz listeners)` : `sounds mostly like ${listWords(style.map((x) => x.w))}`}. It moves at a ${tempoWord}, and the overall energy reads as ${energy[0].w}.`],
    ["Mood", `${cap(listWords(mood.map((x) => x.w)))}. That's the emotional center of the track, and it's the first thing Crate looks for in a match.`],
    ["Vocals", noVox ? "It's instrumental, so the instruments and texture carry all of the feeling." : `${cap(listWords(vox.map((x) => x.w)))} ${vox.length > 1 ? "lead" : "leads"} the song.`],
    ["Instruments", `Built around ${listWords(inst.map((x) => x.w))}.`],
    ["Production", `It's ${listWords(prod.map((x) => x.w))}. ${loudWord}${swingWord}`.trim()],
    ["Where it fits", `It feels made for ${listWords(set.map((x) => x.w))}.`],
    ["Why you might like it", `The pull here is the mix of ${listWords([mood[0].w, genres[0] || style[0].w, (noVox ? inst[0] : vox[0]).w])}${prod[0] ? `, with a production that's ${prod[0].w}` : ""}. Crate will look for songs that hit that same combination, not just the same genre.`],
  ];
  const keys = [mood[0], mood[1], genres.length ? null : style[0], vox[0], inst[0], prod[0]].filter(Boolean);
  return { sections, keys: [...genres.slice(0, 3), ...[...new Map(keys.map((k) => [k.i, k])).values()].map((k) => k.w)], facts: { mood, energy, style: genres.length ? genres.map((w) => ({ w })) : style, vox, inst, prod, set, m, year: s.year } };
}

const breakdowns = new Map(); // song id -> Promise<{sections, keys, profile, facts, review?}>
function describeSong(id, audioSource) {
  if (breakdowns.has(id)) return breakdowns.get(id);
  const p = (async () => {
    let s = songs.get(id);
    if (!s) throw new Error("Song not found");
    // Hear a second clip of the song (when the other catalog has it) and fetch its real tempo.
    if (!s.twoClips && s.source !== "file") {
      const second = await secondOpinion(s);
      s = { ...s, twoClips: true, bpm: second.bpm || s.bpm || null };
      if (second.emb) { s.emb = average([s.emb, second.emb]); }
      await saveSong(s);
    }
    const truth = s.source === "file" ? { tags: [], begin: null } : await mbArtist(artistHead(s.artist), true);
    const vecs = await getTraitVecs();
    const stats = traitStats(vecs);
    const profile = profileOf(s.emb, vecs, stats);
    let m = s.measure || null;
    if (!m) {
      try {
        const buf = audioSource ? await audioSource.arrayBuffer() : await fetchPreview(s);
        if (buf) m = await measureBuffer(buf);
      } catch {}
    }
    if (s.source !== "file") s = await songMeta(s);
    if (songs.has(id)) await saveSong({ ...s, measure: m });
    const mm = m || {};
    if (s.bpm) { mm.bpm = s.bpm; }
    return { ...composeBreakdown(s, profile, Object.keys(mm).length ? mm : null, truth.tags), profile, tags: truth.tags, year: +s.year || null, title: s.title, artist: s.artist };
  })();
  breakdowns.set(id, p);
  p.catch(() => breakdowns.delete(id));
  return p;
}

// The blended "description" that steers matching: what the picked songs share.
function blendProfiles(profiles) {
  const n = profiles.length;
  return profiles[0].map((_, i) => {
    const vals = profiles.map((p) => p[i]);
    const avg = vals.reduce((a, b) => a + b, 0) / n;
    // Traits every song has count more than ones only a single song has.
    return n > 1 ? 0.5 * avg + 0.5 * (avg > 0 ? Math.min(...vals) : Math.max(...vals)) : avg;
  });
}
// Which traits the matching leans on: the strongest ones, plus a few the song clearly is NOT.
function descWeights(profile, skipStyle = false) {
  const ranked = profile.map((z, i) => ({ z, i })).filter((x) => !(skipStyle && ALL_TRAITS[x.i].c === "style")).sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
  return ranked.filter((x) => Math.abs(x.z) > 0.5).slice(0, 28);
}
function descScoreOf(weights, prof) {
  let s = 0, t = 0;
  for (const { z, i } of weights) { s += z * prof[i]; t += Math.abs(z); }
  return t ? s / t : 0;
}
function matchedTraits(desc, prof) {
  return desc.filter(({ z }) => z > 0).map(({ i, z }) => ({ w: ALL_TRAITS[i].w, s: Math.min(z, prof[i]) }))
    .sort((a, b) => b.s - a.s).filter((x) => x.s > 0.3).slice(0, 4).map((x) => x.w);
}

/* breakdown panel under the picked songs */
// A preference belongs to this combination of songs, not every future search.
const focusTraits = new Set();
function renderFocus(profiles) {
  const box = $("focusTraits");
  box.replaceChildren();
  box.classList.toggle("hidden", !picked.length);
  if (!picked.length) return;
  const choices = new Set(focusTraits);
  for (const category of CAT_IDX) {
    const best = category.map(i => ({i, z:Math.max(...profiles.map(p => p[i]))}))
      .sort((a,b) => b.z - a.z)[0];
    if (best.z > 0.5) choices.add(best.i);
  }
  const label = document.createElement("strong");
  label.textContent = "What do you want to hear again?";
  const hint = document.createElement("span");
  hint.className = "hint";
  hint.textContent = "Pick up to three qualities for your next search, or leave it open.";
  const options = document.createElement("div");
  options.className = "focusOptions";
  const select = document.createElement("select");
  select.setAttribute("aria-label", "Add another quality");
  select.add(new Option("All qualities…", ""));
  for (const category of CATS) {
    const group = document.createElement("optgroup");
    group.label = category[0].toUpperCase() + category.slice(1);
    ALL_TRAITS.forEach(({c,w}, i) => {
      if (c === category) group.append(new Option(w, i));
    });
    select.append(group);
  }
  function sync() {
    const full = focusTraits.size >= 3;
    for (const b of options.querySelectorAll("button")) {
      const active = focusTraits.has(+b.value);
      b.setAttribute("aria-pressed", String(active));
      b.disabled = full && !active;
    }
    select.disabled = full;
    for (const option of select.options) option.disabled = !!option.value && focusTraits.has(+option.value);
  }
  function chip(i) {
    const button = document.createElement("button");
    button.type = "button";
    button.value = i;
    button.textContent = ALL_TRAITS[i].w;
    button.onclick = () => {
      if (focusTraits.has(i)) focusTraits.delete(i);
      else if (focusTraits.size < 3) focusTraits.add(i);
      sync();
    };
    options.append(button);
    return button;
  }
  choices.forEach(chip);
  select.onchange = () => {
    if (!select.value || focusTraits.size >= 3) return;
    const i = +select.value;
    const button = options.querySelector('button[value="' + i + '"]') || chip(i);
    focusTraits.add(i);
    select.value = "";
    sync();
    button.focus();
  };
  box.append(label, hint, options, select);
  sync();
}
function renderBreakdowns() {
  renderFocus([]);
  const box = $("breakdowns");
  const ids = [...picked];
  box.textContent = "";
  box.classList.toggle("hidden", !ids.length);
  if (!ids.length) return;
  const h = document.createElement("h3"); h.textContent = ids.length > 1 ? "What Crate hears in your songs" : "What Crate hears in your song"; box.append(h);
  ids.forEach((id, k) => {
    const s = songs.get(id);
    const d = document.createElement("details"); d.className = "bd"; d.dataset.id = id;
    if (k === ids.length - 1) d.open = true;
    const sum = document.createElement("summary"); sum.textContent = `${s.title} — ${s.artist}`;
    const body = document.createElement("div"); body.className = "bdbody"; body.textContent = "Listening closely and writing up the song…";
    d.append(sum, body); box.append(d);
    describeSong(id).then((b) => fillBreakdown(body, b)).catch((e) => { if (!isCancel(e)) body.textContent = `Couldn't break this song down (${e.message}).`; });
  });
  Promise.allSettled(ids.map(id => describeSong(id))).then(results => {
    if (box.contains(h) && !$("focusTraits").contains(document.activeElement)) {
      renderFocus(results.filter(r => r.status === "fulfilled").map(r => r.value.profile));
    }
  });
  const blend = document.createElement("p"); blend.id = "blendLine"; blend.className = "hint"; box.append(blend);
  if (ids.length > 1) {
    Promise.all(ids.map((id) => describeSong(id))).then((bs) => {
      if (!document.body.contains(blend)) return;
      const shared = descWeights(blendProfiles(bs.map((b) => b.profile))).filter((x) => x.z > 0).slice(0, 5).map((x) => ALL_TRAITS[x.i].w);
      blend.textContent = `Blended vibe Crate will match: ${listWords(shared)}.`;
    }).catch(() => {});
  }
}
function fillBreakdown(body, b) {
  body.textContent = "";
  if (b.review) { const r = document.createElement("p"); r.className = "review"; r.textContent = b.review; body.append(r); }
  const dl = document.createElement("dl");
  for (const [k, v] of b.sections) {
    const dt = document.createElement("dt"); dt.textContent = k;
    const dd = document.createElement("dd"); dd.textContent = v;
    dl.append(dt, dd);
  }
  const chips = document.createElement("p"); chips.className = "keys";
  chips.textContent = "Crate matches on: " + b.keys.join(" · ");
  body.append(dl, chips);
  if (!b.review && !phoneMode) {
    const btn = document.createElement("button"); btn.className = "small"; btn.textContent = "Write this up as a review";
    btn.addEventListener("click", () => writeReview(b, body, btn));
    body.append(btn);
    if (navigator.gpu && !b.autoTried) { b.autoTried = true; writeReview(b, body, btn); }
  }
}
function showFileBreakdown(b) {
  const box = $("breakdowns");
  box.textContent = ""; box.classList.remove("hidden");
  const h = document.createElement("h3"); h.textContent = "What Crate hears in your file"; box.append(h);
  const d = document.createElement("details"); d.className = "bd"; d.open = true;
  const sum = document.createElement("summary"); sum.textContent = b.title;
  const body = document.createElement("div"); body.className = "bdbody";
  d.append(sum, body); box.append(d);
  fillBreakdown(body, b);
}
// The on-device writer turns the breakdown into a short review. It only uses the facts above.
let reviewQueue = Promise.resolve();
function writeReview(b, body, btn) {
  if (b.writing) return;
  b.writing = true;
  btn.disabled = true; btn.textContent = "Writing a review on your device…";
  reviewQueue = reviewQueue.then(async () => {
    const f = b.facts;
    const facts = [
      `Song: "${b.title}" by ${b.artist}`,
      `Style: ${f.style.map((x) => x.w).join(", ")}${f.year ? `; released ${f.year}` : ""}`,
      `Mood: ${f.mood.map((x) => x.w).join(", ")}`,
      `Energy: ${f.energy.map((x) => x.w).join(", ")}${f.m?.bpm ? `, about ${f.m.bpm} BPM` : ""}`,
      `Vocals: ${f.vox.map((x) => x.w).join(", ")}`,
      `Instruments: ${f.inst.map((x) => x.w).join(", ")}`,
      `Production: ${f.prod.map((x) => x.w).join(", ")}`,
      `Fits: ${f.set.map((x) => x.w).join(", ")}`,
    ].join("\n");
    const messages = [
      { role: "system", content: "You are a music critic writing for a discovery app. Use ONLY the facts given. Never mention lyrics or what the song is about, the artist's history, popularity, or awards. No hype words like 'amazing' or 'masterpiece'." },
      { role: "user", content: `${facts}\n\nWrite a vivid 4-sentence review of how this song sounds and feels, and why a listener might love it. Write only the review.\n/no_think` },
    ];
    try {
      const res = await askLLM({ messages, hasGPU: !!navigator.gpu, maxTokens: 220 });
      const text = (res.text || "").replace(/<think>[\s\S]*?<\/think>/g, "").replace(/^\s*(review|here.*?:)\s*:?/i, "").trim().replace(/^"([\s\S]*)"$/, "$1");
      if (text.length > 120 && !/[<{}]|\bfacts?\b|as an ai|lyric/i.test(text)) {
        b.review = text + " (Written on your device by Qwen3 from Crate's analysis.)";
        fillBreakdown(body, b);
      } else { btn.textContent = "The writer's answer came out garbled. The breakdown above still applies."; }
    } catch (e) {
      btn.textContent = isCancel(e) ? "Write this up as a review" : "This device couldn't run the writer. The breakdown above still applies.";
      btn.disabled = isCancel(e) ? false : true;
    } finally { b.writing = false; }
  });
}
