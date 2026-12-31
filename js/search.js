// The Discover search: picking starting songs, then running the search.
"use strict";

/* ---------- picking seed songs ---------- */
let tab = "lib", picked = [], seedFile = null;
// How several songs are combined. In between: one blended sound. Balanced: the blend plus whichever of your
// songs each match is closest to (how playlists work). Around each song: mostly closeness to any one of them.
const BLEND = {
  mid: { w: 1, k: 1, label: "In between", hint: "Songs that sit between all of yours, like one blended sound." },
  balanced: { w: 0.5, k: 1, label: "Balanced", hint: "Fits the blend, and stays close to at least one of your songs." },
  each: { w: 0.15, k: 1, label: "Around each song", hint: "Matches for each song you picked, shared out across the list." },
};
let blendMode = "balanced";
try { const b = localStorage.getItem("crate.blend"); if (BLEND[b]) blendMode = b; } catch {}
const pickWeight = new Map(); // song id → 2 when you lean toward it
// The sound to match: your picks blended (leaned-toward songs count twice), plus each song on its own.
function seedVectors() {
  const embs = picked.flatMap((id) => Array(pickWeight.get(id) || 1).fill(songs.get(id).emb));
  const target = average(embs);
  if (picked.length < 2) return { target, targets: null };
  const m = BLEND[blendMode];
  return { target, targets: Object.assign(embs.slice(), { w: m.w, k: m.k }) };
}
// Spread "around each song" results so every picked song gets its share of the list.
function shareOut(groups, seedIds, n) {
  const embs = seedIds.map((id) => songs.get(id)?.emb).filter(Boolean);
  const buckets = embs.map(() => []);
  for (const g of groups) {
    const e = g.songs[0]?.s.emb; if (!e) continue;
    let bi = 0, bd = -2; embs.forEach((t, i) => { const d = dot(t, e); if (d > bd) { bd = d; bi = i; } });
    buckets[bi].push(g);
  }
  const out = [];
  for (let r = 0; out.length < n && buckets.some((b) => b[r]); r++) for (const b of buckets) if (b[r] && out.length < n) out.push(b[r]);
  return out;
}
// Recent vibes: the song combinations you searched from, one tap to search them again.
let vibes = [];
try { vibes = JSON.parse(localStorage.getItem("crate.vibes")) || []; } catch {}
function saveVibe(ids, focus) {
  const key = ids.join("|");
  vibes = [{ ids, focus, w: ids.filter((id) => pickWeight.get(id) > 1) }, ...vibes.filter((v) => v.ids.join("|") !== key)].slice(0, 6);
  try { localStorage.setItem("crate.vibes", JSON.stringify(vibes)); } catch {}
}
function vibeLabel(ids) {
  const ss = ids.map((id) => songs.get(id)).filter(Boolean);
  return ss.length === 1 ? `${ss[0].title} — ${artistHead(ss[0].artist)}` : ss.map((s) => s.title).join(" + ");
}
function searchBusy() {
  if (finding) status("A search is already running. Cancel it first, or wait for it to finish.", true);
  return finding;
}
function searchFrom(ids, lean = [], focus = []) {
  if (searchBusy()) return;
  document.querySelector('[data-tab="lib"]').click();
  picked = ids.filter((id) => songs.has(id)).slice(0, MAX_PICKS);
  pickWeight.clear(); lean.forEach((id) => pickWeight.set(id, 2));
  $("libSearch").value = "";
  renderPicked();
  focusTraits.clear();
  focus.filter(i => Number.isInteger(i) && ALL_TRAITS[i]).slice(0, 3).forEach(i => focusTraits.add(i));
  renderFocus([]);
  document.querySelector('[aria-label="Find songs"]').scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "start" });
  $("find").click();
}
// Dig from here: search again from a result, keeping a trail you can step back along.
let digTrail = [];
function digFrom(s) {
  if (searchBusy()) return;
  learnFrom(s,0.2,"search");
  if (picked.length) digTrail = [...digTrail, { ids: [...picked], focus:[...focusTraits], lean: picked.filter((id) => pickWeight.get(id) > 1) }].slice(-8);
  searchFrom([s.id]);
}
function renderTrail() {
  const box = $("digTrail"); box.textContent = "";
  box.classList.toggle("hidden", !digTrail.length);
  if (!digTrail.length) return;
  const lab = document.createElement("span"); lab.className = "triallab"; lab.textContent = "Dig trail:"; box.append(lab);
  digTrail.forEach((step, i) => {
    const b = document.createElement("button"); b.className = "crumb"; b.textContent = vibeLabel(step.ids);
    b.setAttribute("aria-label", `Go back to ${vibeLabel(step.ids)}`);
    b.onclick = () => { if (searchBusy()) return; const st = digTrail[i]; digTrail = digTrail.slice(0, i); searchFrom(st.ids, st.lean, st.focus); };
    box.append(b, Object.assign(document.createElement("span"), { className: "arrow", textContent: "→" }));
  });
  const now = document.createElement("span"); now.className = "crumb now"; now.textContent = picked.length ? vibeLabel(picked) : "…"; box.append(now);
  const x = document.createElement("button"); x.className = "linkish cleartrail"; x.textContent = "Clear trail";
  x.onclick = () => { digTrail = []; renderTrail(); };
  box.append(x);
}
function renderVibes() {
  const box = $("recentVibes"); box.textContent = "";
  const list = vibes.filter((v) => v.ids.every((id) => songs.has(id)) && v.ids.join("|") !== picked.join("|")).slice(0, 4);
  box.classList.toggle("hidden", !list.length || picked.length > 0 || pickJobs.length > 0);
  if (!list.length) return;
  const lab = document.createElement("span"); lab.className = "pickhead"; lab.textContent = "Recent vibes"; box.append(lab);
  for (const v of list) {
    const b = document.createElement("button"); b.className = "vibe";
    const s0 = songs.get(v.ids[0]);
    if (s0?.artwork) { const img = new Image(); img.src = s0.artwork; img.alt = ""; b.append(img); }
    b.append(vibeLabel(v.ids) + (v.ids.length > 1 ? ` (${v.ids.length})` : ""));
    b.onclick = () => { if (searchBusy()) return; digTrail = []; searchFrom(v.ids, v.w || [], v.focus); };
    box.append(b);
  }
}
function renderBlend() {
  const box = $("blendBox");
  box.classList.toggle("hidden", picked.length < 2);
  box.querySelectorAll("[data-blend]").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.blend === blendMode)));
  $("blendHint").textContent = BLEND[blendMode].hint;
}
document.querySelectorAll("[data-blend]").forEach((b) => b.addEventListener("click", () => {
  blendMode = b.dataset.blend;
  try { localStorage.setItem("crate.blend", blendMode); } catch {}
  renderBlend();
}));
document.querySelectorAll("[data-tab]").forEach((b) => b.addEventListener("click", () => {
  if (tab !== b.dataset.tab) editPicks();
  tab = b.dataset.tab;
  document.querySelectorAll("[data-tab]").forEach((x) => x.setAttribute("aria-selected", x === b));
  document.querySelectorAll("[data-panel]").forEach((p) => p.classList.toggle("hidden", p.dataset.panel !== tab));
}));
// Live predictions as you type: your library first, then online catalogs.
let suggestSeq = 0, suggestTimer = null, suggestItems = [], suggestIndex = -1;
function suggestRow(c, label) {
  const li = document.createElement("li");
  li.setAttribute("role", "option");
  const img = document.createElement(c.artwork ? "img" : "div");
  img.className = "sart";
  if (c.artwork) { img.loading = "lazy"; img.src = c.artwork; img.alt = ""; } else img.textContent = "♪";
  const txt = document.createElement("div"); txt.className = "stxt";
  const t = document.createElement("div"); t.className = "st"; t.textContent = c.title;
  const a = document.createElement("div"); a.className = "sa"; a.textContent = c.artist;
  txt.append(t, a);
  const tag = document.createElement("span"); tag.className = "ssrc"; tag.textContent = label;
  li.append(img, txt, tag);
  li.addEventListener("mousedown", e => e.preventDefault());
  li.addEventListener("click", () => chooseSuggestion(c));
  return li;
}
function drawSuggestions(lib, online, loading) {
  const ul = $("suggest");
  ul.textContent = "";
  $("libSearch").removeAttribute("aria-activedescendant");
  suggestItems = []; suggestIndex = -1;
  const libKeys = new Set(lib.map(songKey));
  for (const s of lib) { ul.append(suggestRow(s, "In your library")); suggestItems.push(s); }
  for (const c of online) {
    if (libKeys.has(songKey(c))) continue;
    ul.append(suggestRow(c, c.source === "audius" ? "Audius" : c.source === "apple" ? "Apple Music" : "Deezer")); suggestItems.push(c);
  }
  if (loading) { const li = document.createElement("li"); li.className = "shint"; li.textContent = "Searching music catalogs…"; ul.append(li); }
  else if (!suggestItems.length) { const li = document.createElement("li"); li.className = "shint"; li.textContent = "No songs found. Check the spelling, or try just the song title."; ul.append(li); }
  ul.classList.toggle("hidden", !ul.children.length);
}
function highlight(i) {
  const rows = [...$("suggest").querySelectorAll("li[role=option]")];
  if (!rows.length) return;
  suggestIndex = (i + rows.length) % rows.length;
  rows.forEach((r, k) => {
    r.id = "option-" + k;
    r.classList.toggle("on", k === suggestIndex);
    r.setAttribute("aria-selected", String(k === suggestIndex));
  });
  $("libSearch").setAttribute("aria-activedescendant", rows[suggestIndex].id);
  rows[suggestIndex].scrollIntoView({ block: "nearest" });
}
$("libSearch").addEventListener("input", () => {
  pickRevision++;
  if (lite) lightRun++;
  const raw = $("libSearch").value.trim();
  const q = norm(raw);
  clearTimeout(suggestTimer);
  const seq = ++suggestSeq;
  if (q.length < 2) { $("suggest").classList.add("hidden"); suggestItems = []; return; }
  const lib = [...songs.values()].filter((s) => q.split(" ").every((w) => norm(`${s.title} ${s.artist}`).includes(w))).slice(0, 3);
  drawSuggestions(lib, [], true);
  suggestTimer = setTimeout(async () => {
    const update = (items, loading) => {
      if (seq !== suggestSeq || document.activeElement !== $("libSearch")) return;
      // Keep a highlighted option stable even if another catalog answers late.
      if (suggestIndex < 0) drawSuggestions(lib, items, loading);
      else if (!loading) $("suggest").querySelector(".shint")?.remove();
    };
    const online = await cachedSuggestions(raw, items => update(items, true));
    update(online, false);
  }, 250);
});
$("libSearch").addEventListener("keydown", (e) => {
  const open = !$("suggest").classList.contains("hidden") && suggestItems.length;
  if (e.key === "ArrowDown" && open) { e.preventDefault(); highlight(suggestIndex + 1); }
  else if (e.key === "ArrowUp" && open) { e.preventDefault(); highlight(suggestIndex - 1); }
  else if (e.key === "Escape") { suggestSeq++; clearTimeout(suggestTimer); $("suggest").classList.add("hidden"); }
  else if (e.key === "Enter") {
    e.preventDefault();
    if (open && suggestIndex >= 0) chooseSuggestion(suggestItems[suggestIndex]);
    else $("find").click();
  }
});
$("libSearch").addEventListener("blur", () => setTimeout(() => $("suggest").classList.add("hidden"), 150));
// Wait for every selected song. A manual search, edit or cancellation
// invalidates the pending handoff, even if the audio finishes later.
let pickRevision = 0;
function editPicks() {
  pickRevision++;
  if (finding && findJob?.automatic && !findJob.shown) findJob.cancelled = true;
}
$("buildBlend").addEventListener("change", editPicks);
async function searchAfterPicks(revision, jobs) {
  const ids = await Promise.all(jobs);
  if (!ids.every(Boolean) || revision !== pickRevision || !picked.length ||
      tab !== "lib" || !inView("search") || $("buildBlend").checked || $("libSearch").value.trim()) return;
  if (finding && findJob?.cancelled) await findRun;
  if (revision !== pickRevision || !inView("search")) return;
  if (finding && !findJob?.automatic) return status("Finish the current search, then press Find for your new picks.");
  findSongs(true);
}
const MAX_PICKS = 5;
let pickJobs = [];
function chooseSuggestion(c) {
  if (lite) return lightSearch(c);
  $("suggest").classList.add("hidden");
  $("libSearch").value = "";
  clearTimeout(suggestTimer); suggestSeq++;
  if (picked.length + pickJobs.length >= MAX_PICKS) return status(`You can blend up to ${MAX_PICKS} songs. Remove one (✕) to add another.`, true);
  editPicks();
  const job = { cancelled: false };
  const p = addPick(c, job).catch(e => {
    if (!job.cancelled && !isCancel(e)) status(e.message, true);
  }).finally(() => {
    pickJobs = pickJobs.filter(x => x !== p);
    renderPicked();
  });
  p.job = job;
  pickJobs.push(p);
  renderPicked(c);
  if ($("buildBlend").checked) $("libSearch").focus();
  else {
    $("libSearch").blur();
    searchAfterPicks(pickRevision, [...pickJobs]);
  }
}
// Make sure a song is in the library (listening to it if it's new) and return its id.
async function ensureSong(c, job) {
  const existing = songs.get(c.id) || (c.source !== "audius" && songByKey(c));
  if (existing) return existing.id;
  status(`Listening to "${c.title}" by ${c.artist}…`);
  if (!(await listenTo(c, job))) throw new Error(`The preview for "${c.title}" isn't available. Try another version of it.`);
  updateStat();
  return c.id;
}
async function addPick(c, job) {
  const id = await ensureSong(c, job);
  check(job);
  if (!picked.includes(id)) picked.push(id);
  renderPicked();
  if (!finding) status($("buildBlend").checked
    ? `Added "${c.title}". Add another song or press Find.`
    : `Added "${c.title}".`);
  return id;
}
async function addFromSearch(query, job) {
  status(`Looking up "${query}" in music catalogs…`);
  const results = await searchSongs(query, 1);
  check(job);
  if (!results.length) throw new Error(`Couldn't find "${query}" in the music catalogs. Check the spelling, or pick from the list as you type.`);
  $("libSearch").value = "";
  return addPick(results[0], job);
}
let shownBreakdowns = "";
function cancelPicks() {
  editPicks();
  for (const p of pickJobs) p.job.cancelled = true;
  pickJobs = [];
  renderPicked();
}
$("stopPick").onclick = () => {
  cancelPicks();
  if (finding) $("cancelFind").click();
  else {
    if (!adding && !plBusy) resetAudioWorker();
    status("Analysis cancelled. Choose another song to continue.");
  }
};
function renderPicked(loading) {
  $("stopPick").classList.toggle("hidden", !pickJobs.length);
  if (picked.join("|") !== shownBreakdowns) { focusTraits.clear(); shownBreakdowns = picked.join("|"); renderBreakdowns(); }
  const box = $("picked");
  box.textContent = "";
  if (picked.length || pickJobs.length) {
    const lab = document.createElement("div"); lab.className = "pickhead";
    lab.textContent = `Your vibe (${picked.length}${pickJobs.length ? ` + ${pickJobs.length} loading` : ""} of ${MAX_PICKS})`;
    box.append(lab);
  }
  if (loading) {
    const chip = document.createElement("span"); chip.className = "loading";
    chip.textContent = `Listening to ${loading.title}…`;
    box.append(chip);
  }
  for (const id of picked) {
    const s = songs.get(id);
    if (!s) continue;
    const chip = document.createElement("span");
    if (s.artwork) {
      const img = new Image(); img.src = s.artwork; img.alt = ""; chip.append(img);
    }
    chip.append(`${s.title} — ${s.artist}`);
    if (s.previewUrl || s.applePreview) chip.append(playButton(s));
    if (picked.length > 1) {
      const lean = document.createElement("button"); lean.className = "lean";
      const on = pickWeight.get(id) > 1;
      lean.textContent = on ? "★" : "☆"; lean.setAttribute("aria-pressed", String(on));
      lean.setAttribute("aria-label", `Lean toward ${s.title}`); lean.title = on ? "Counts double. Tap to make it count the same as the others." : "Lean toward this song: it counts double";
      lean.addEventListener("click", () => { if (on) pickWeight.delete(id); else pickWeight.set(id, 2); renderPicked(); });
      chip.classList.toggle("leaned", on);
      chip.append(lean);
    }
    const x = document.createElement("button");
    x.textContent = "✕"; x.setAttribute("aria-label", `Remove ${s.title}`);
    x.addEventListener("click", () => { editPicks(); picked = picked.filter((p) => p !== id); pickWeight.delete(id); renderPicked(); });
    chip.append(x); box.append(chip);
  }
  const findLabel = $("find").querySelector(".findLabel");
  if (findLabel) findLabel.textContent = picked.length > 1 ? `Find songs like these ${picked.length}` : "Find similar songs";
  if (picked.length > 1) {
    const clr = document.createElement("button"); clr.className = "clearpicks"; clr.textContent = "Clear all";
    clr.addEventListener("click", () => { editPicks(); picked = []; pickWeight.clear(); renderPicked(); });
    box.append(clr);
  }
  renderBlend(); renderVibes(); renderTrail();
}
function setSeedFile(f) { if (f) { seedFile = f; $("fileName").textContent = f.name; } }
$("seedFile").addEventListener("change", (e) => setSeedFile(e.target.files[0]));
const drop = $("fileDrop");
drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); setSeedFile(e.dataTransfer.files[0]); });

/* ---------- searching ---------- */
let statusTarget = "findStatus"; // the playlist section points this at its own status line while it works
const status = (m, err) => { const el = $(statusTarget); el.textContent = m; el.classList.toggle("err", !!err); progressFrom(statusTarget, m); };

/* ---------- loading bars ---------- */
let prog = null;
function drawProgress(p) {
  for (const id of p.bars) {
    const el = $(id); if (!el) continue;
    el.classList.remove("hidden");
    el.querySelector("i").style.width = "30%";
    el.querySelector("b").textContent = "";
    el.removeAttribute("aria-valuenow");
  }
}
function startProgress(statusId, flow, extra = null) {
  if (prog) endProgress(false);
  prog = { statusId, flow, bars: [statusId + "Bar", extra?.bar].filter(Boolean), mirror: extra?.msg || null };
  drawProgress(prog);
}
function progressFrom(statusId, m) {
  if (!prog || prog.statusId !== statusId) return;
  if (prog.mirror && $(prog.mirror)) $(prog.mirror).textContent = m;
  // Each stage reports its own counts in the live status. Overall duration is unknown.
}
function endProgress(ok) {
  if (!prog) return;
  const p = prog; prog = null;
  for (const id of p.bars) {
    const el = $(id); if (!el) continue;
    el.classList.add("hidden");
  }
}
let finding = false, findJob = null, findRun = null;
$("find").addEventListener("click", () => findSongs(false));
async function findSongs(automatic) {
  if (lite) return lightSearch();
  pickRevision++;
  if (typeof plBusy !== "undefined" && plBusy) return status("The playlist search is still running. Wait for it to finish, or cancel it, first.", true);
  // A new search while one is running replaces it: stop the old one first.
  if (finding && findJob) {
    findJob.cancelled = true;
    resetAudioWorker();
    try { await findRun; } catch {}
  }
  let done;
  findRun = new Promise((r) => (done = r));
  let target, targets = null, exclude = new Set(), descProfile = null, descTags = [], descYear = null;
  $("sameS").classList.add("hidden"); $("sameList").textContent = "";
  const job = (findJob = { cancelled: false, automatic });
  const find = $("find");
  find.disabled = true;
  $("autoNotice").textContent = automatic ? "Finding similar songs…" : "";
  find.setAttribute("aria-busy","true");
  finding = true; $("cancelFind").classList.remove("hidden");
  startProgress("findStatus", "find");
  let focus = [];
  let prodLinks = null, prodCredits = [], lbLinks = null;
  clearTimeout(suggestTimer); suggestSeq++; $("suggest").classList.add("hidden"); // drop any late suggestions
  try {
    if (tab === "lib") {
      // Text still in the search box means the person wants that song: use it, not an older pick.
      if (pickJobs.length) { status("Finishing the songs you added…"); await Promise.allSettled(pickJobs); check(job); }
      const typed = $("libSearch").value.trim();
      if (typed && picked.length < MAX_PICKS) {
        const q = norm(typed);
        const hit = q && [...songs.values()].find((s) => norm(`${s.title} ${s.artist}`) === q || norm(s.title) === q);
        if (hit) { if (!picked.includes(hit.id)) picked.push(hit.id); renderPicked(); $("libSearch").value = ""; }
        else await addFromSearch(typed, job);
        check(job);
      }
      if (!picked.length) throw new Error("Type a song (and artist) to search from.");
      // Allow a first song to reach the existing related-artist discovery steps.
      focus = [...focusTraits];
      picked.forEach((id) => exclude.add(id));
      status(picked.length > 1 ? "Reading your songs closely…" : "Reading your song closely…");
      try {
        const bs = await orCancel(Promise.all(picked.map((id) => describeSong(id))), job);
        descProfile = blendProfiles(bs.flatMap((b,i) => Array(pickWeight.get(picked[i]) || 1).fill(b.profile)));
        descTags = mergeTags(bs.map((b) => b.tags || []).filter((t) => t.length));
        const ys = bs.map((b) => b.year).filter(Boolean);
        descYear = ys.length ? Math.round(ys.reduce((a, b) => a + b, 0) / ys.length) : null;
      } catch (e) { if (isCancel(e)) throw e; }
      check(job);
      ({ target, targets } = seedVectors()); // after the second clip has been heard
      saveVibe([...picked], focus);
      // Shared producers, listener overlap and related artists don't depend on each other: look them up together.
      status("Finding related artists, shared producers and what fans also play…");
      const seedSongs = picked.map((id) => songs.get(id));
      const [pr, lb] = await Promise.all([
        discoverByProducers(seedSongs, job, levelNow()),
        discoverByListeners(seedSongs.map((s) => s.artist), job, levelNow()),
        discoverFrom([...new Set(seedSongs.map((s) => s.artist))], job, levelNow()),
      ]);
      ({ links: prodLinks, credits: prodCredits } = pr);
      lbLinks = lb;
    } else if (tab === "text" && !songs.size) {
      throw new Error("Add some artists in Library before searching by description.");
    } else if (tab === "file") {
      if (!seedFile) throw new Error("Choose a song file first.");
      status("Listening to your file…");
      target = await embedAudio(await seedFile.arrayBuffer());
      check(job);
      try {
        status("Reading your file closely…");
        const vecs = await getTraitVecs();
        descProfile = profileOf(target, vecs, traitStats(vecs));
        let m = null; try { m = await measureBuffer(await seedFile.arrayBuffer()); } catch {}
        showFileBreakdown({ ...composeBreakdown({ title: seedFile.name.replace(/\.[^.]+$/, ""), artist: "your file" }, descProfile, m), profile: descProfile, title: seedFile.name, artist: "your file" });
      } catch (e) { if (isCancel(e)) throw e; }
      check(job);
    } else {
      const text = $("desc").value.trim();
      if (!text) throw new Error("Describe the sound you're after.");
      status("Reading your description…");
      try { target = await textVector(text); } catch (error) {
        if (!phoneMode || isCancel(error)) throw error;
        const ids = traitsForWords(text.toLowerCase());
        if (!ids.length) throw new Error("On mobile, try a specific musical quality like jazz, acoustic guitar or dreamy vocals.");
        const vecs = await getTraitVecs();
        target = average(ids.map(i => vecs[i]));
      }
      check(job);
    }
    const seedKeys = new Set(tab === "lib" ? picked.map((id) => primaryArtist(songs.get(id).artist)) : []);
    const lvl = levelNow();
    let desc = null;
    if (descProfile) {
      if (tab !== "text") await discoverByDescription(descProfile, job, lvl, descTags, descYear);
      check(job);
      const vecs = await getTraitVecs();
      const g = nameTags(descTags, 3);
      const sentence = [...focus.map(i => ALL_TRAITS[i].p), descYear && g.length ? `${Math.floor(descYear / 10) * 10}s ${g.join(", ")}` : g.join(", "),
        ...descWeights(descProfile, g.length > 0).filter((x) => x.z > 0).slice(0, 5).map((x) => ALL_TRAITS[x.i].p)].filter(Boolean).join(", ");
      let textEmb = null;
      try { status("Matching songs against the written description…"); textEmb = await textVector(sentence); } catch (e) { if (isCancel(e)) throw e; }
      check(job);
      desc = { vecs, focus, weights: withTaste(descWeights(descProfile, descTags.length > 0)), textEmb, tags: descTags, year: descYear, many: tab === "lib" && picked.length > 1, producers: prodLinks, listeners: lbLinks, tune: activeTune() };
    }
    if (!desc && focus.length) {
      desc = { vecs:await getTraitVecs(), focus, weights:[], tags:[], producers:prodLinks, listeners:lbLinks };
      check(job);
    }
    const spread = targets && blendMode === "each";
    const pickN = spread ? DISCOVER_N + 8 : DISCOVER_N;
    let { groups, scorer, shortBy, pool, recent } = await pickArtists(target, exclude, seedKeys, lvl, desc, undefined, pickN, targets, job);
    check(job);
    if (desc && groups.length) {
      // Follow the best new matches outward, then pick again with the bigger pool.
      const added = await snowball(groups, job, lvl);
      check(job);
      if (added) ({ groups, scorer, shortBy, pool, recent } = await pickArtists(target, exclude, seedKeys, lvl, desc, undefined, pickN, targets, job));
      check(job);
    }
    const seedIds = tab === "lib" ? [...picked] : [];
    groups = spread ? shareOut(groups, seedIds, DISCOVER_N) : groups.slice(0, DISCOVER_N);
    const state = { recent, groups, scorer, exclude, desc, target, targets, seedIds, blend: targets ? blendMode : null, seedKeys, lvl, skip: new Set(), isText: tab === "text", pool };
    lastSearch = { target, state, mode: tab, seedLabel: tab === "lib" ? picked.map((id) => `"${songs.get(id).title}" by ${songs.get(id).artist}`).join(", ") : tab === "file" ? `the file "${seedFile.name}"` : `the description "${$("desc").value.trim()}"` };
    renderResults(state);
    if (!groups.length) throw new Error("No fresh matches yet. Add artists in Library or clear recent lists under Recommendation history.");
    job.shown = true;
    $("autoNotice").textContent = "";
    find.disabled = false;
    find.removeAttribute("aria-busy");
    await deepen(state, job, DISCOVER_HEAR);
    await deepenTop(state, job);
    if (seedIds.length) await sameArtistsDiscover(state, job);
    const nNew = groups.filter((g) => g.isNew).length;
    const blend = (tab === "lib" && picked.length > 1 ? `${BLEND[blendMode].label}: ${picked.length} songs. ` : "") + (lvl.max !== Infinity ? `${lvl.label}. ` : "") +
      (shortBy ? `Only found ${DISCOVER_N - shortBy} artists that small so far, so the rest are the smallest close matches. ` : "");
    const prodNote = prodCredits.length ? ` Producer credits used: ${listWords([...new Set(prodCredits.map((c) => c.name))].slice(0, 4))}.` : "";
    status(nNew === groups.length ? `${blend}${groups.length} artists new to you, each with their songs ranked by how much you're likely to like them.${prodNote}` :
      `${nNew} new artists, plus ${groups.length - nNew} you know because Crate hasn't found enough new ones yet. Searching from more songs grows the pool.`);
  } catch (e) {
    if (findJob !== job) return; // replaced by a newer search; let that one report
    if ((isCancel(e) || job.cancelled) && job.shown) status("Stopped. Showing the songs Crate has listened to so far.");
    else if (isCancel(e) || job.cancelled) status("Search cancelled. Type a different song whenever you're ready.");
    else status(e.message, true);
  } finally {
    if (findJob === job) {
      finding = false; $("cancelFind").classList.add("hidden"); endProgress(job.shown && !job.cancelled);
      $("autoNotice").textContent = "";
      find.disabled = false;
      find.removeAttribute("aria-busy");
    }
    done();
  }
}
// Show the next 10 closest artists, leaving out the ones already shown for this search.
$("moreArtists").addEventListener("click", async () => {
  if (!lastSearch || finding) return;
  const st = lastSearch.state;
  if (!st.target) return;
  st.groups.forEach((g) => st.skip.add(g.key));
  const job = (findJob = { cancelled: false });
  finding = true; $("cancelFind").classList.remove("hidden"); $("moreArtists").disabled = true;
  startProgress("findStatus", "newlist");
  try {
    const spread = st.targets && st.blend === "each";
    let { groups, pool, recent, scorer } = await pickArtists(st.target, st.exclude, st.seedKeys, st.lvl, st.desc, st.skip, spread ? DISCOVER_N + 8 : DISCOVER_N, st.targets || null, job);
    groups = spread ? shareOut(groups, st.seedIds, DISCOVER_N) : groups.slice(0, DISCOVER_N);
    if (!groups.length) { status("You've seen every artist Crate has found for this vibe. Press Find again to go looking for more.", true); return; }
    st.groups = groups;
    Object.assign(st, {recent, scorer, pool, batch:null, touched:false});
    renderResults(st);
    if (inView("search")) $("results").scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "start" });
    job.shown = true;
    await deepen(st, job, DISCOVER_HEAR);
    await deepenTop(st, job);
    status(`${groups.length} more artists for this vibe. Shown ${st.skip.size + groups.length} so far.`);
  } catch (e) {
    if (isCancel(e) || job.cancelled) status("Stopped. Showing what Crate has so far."); else status(e.message, true);
  } finally { if (findJob === job) { finding = false; $("cancelFind").classList.add("hidden"); endProgress(job.shown && !job.cancelled); } $("moreArtists").disabled = false; }
});
$("cancelFind").addEventListener("click", () => {
  if (!finding || !findJob) return;
  findJob.cancelled = true;
  if (pickJobs.length) cancelPicks();
  resetAudioWorker();
  status("Cancelling…");
});
