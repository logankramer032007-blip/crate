// Showing Discover results and explaining each pick.
"use strict";

let lastSearch = null;
function linkRow(L, cls) {
  const links = document.createElement("div"); links.className = cls;
  [["apple", "Apple Music"], ["spotify", "Spotify"], ["soundcloud", "SoundCloud"], ["youtube", "YouTube Music"], ["audius", "Audius"]].forEach(([k, label], i) => {
    if (!L[k]) return;
    const el = document.createElement("a"); el.href = L[k]; el.target = "_blank"; el.rel = "noopener"; el.textContent = label;
    if (i === 0) el.className = "first";
    links.append(el);
  });
  const details = document.createElement("details");
  details.className = "services";
  const summary = document.createElement("summary");
  summary.textContent = "Open in";
  details.append(summary, links);
  return details;
}
function artistLinks(name) {
  const q = encodeURIComponent(name);
  return { apple: `https://music.apple.com/us/search?term=${q}`, spotify: `https://open.spotify.com/search/${q}`, soundcloud: `https://soundcloud.com/search/people?q=${q}`, youtube: `https://music.youtube.com/search?q=${q}` };
}
function moreLabel(g) {
  if (g.loading && g.open) return `Listening to ${g.name}…`;
  if (g.open) return `Hide more by ${g.name}`;
  return g.alternative ? `Better match · More by ${g.name}` : `More by ${g.name}`;
}
function renderResults(state, onlyGroup = null) {
  rememberList(state, "discover", state.groups.flatMap((g) => shownOf(g).map((x) => x.s)));
  const ol = $("resultList");
  const existing = onlyGroup && Array.from(ol.children).find(el => el.dataset.key === onlyGroup.key);
  if (!existing) ol.textContent = "";
  const groups = state.groups;
  state.soundLines ||= {};
  $("results").classList.toggle("hidden", !groups.length || !inView("search"));
  $("results").dataset.filled = groups.length ? "1" : "";
  const emphasis = state.desc?.focus?.map(i => ALL_TRAITS[i].w) || [];
  const seed = (lastSearch?.seedLabel || "") + (emphasis.length ? " · Emphasis on " + listWords(emphasis) : "");
  $("seedLine").textContent = seed ? `Based on ${seed}` : "";
  $("seedLine").classList.toggle("hidden", !seed);
  // A new list that hasn't been explained yet: clear the old explanation.
  if (!groups.some((g) => state.soundLines[g.key])) { $("explainSummary").textContent = ""; $("explainSummary").classList.add("hidden"); $("explainStatus").textContent = ""; }
  const ghi = Math.max(...groups.map((g) => g.score)), glo = Math.min(...groups.map((g) => g.score));
  setTimeout(() => { renderFeedback("search"); paintButtons(); }, 0);
  const seeds = (state.seedIds || []).map((id) => songs.get(id)).filter(Boolean);
  groups.forEach((g, gi) => {
    if (existing && g !== onlyGroup) return;
    const x = g.songs[0];
    if (!x) return;
    const li = document.createElement("li"); li.className = "acard drow"; li.dataset.key = g.key;
    const row = document.createElement("div"); row.className = "dmain";
    const rank = document.createElement("span"); rank.className = "drank"; rank.textContent = gi + 1;
    let art;
    if (x.s.artwork) { art = new Image(); art.src = x.s.artwork; art.alt = ""; art.loading = "lazy"; }
    else { art = document.createElement("div"); art.textContent = "♪"; }
    art.className = "dart";
    const txt = document.createElement("div"); txt.className = "dtxt";
    const t = document.createElement("div"); t.className = "dtitle"; t.textContent = x.s.title;
    const a = document.createElement("div"); a.className = "dartist";
    const nm = document.createElement("strong"); nm.textContent = g.name;
    const rel = ghi === glo ? 1 : (g.score - glo) / (ghi - glo);
    const size = fans[g.key] >= 0 ? ` · ${fanText(fans[g.key])}` : "";
    const fit = g.genre != null && g.genre < 0.1 ? "Different style, similar sound" : rel > 0.66 ? "Fits the vibe closely" : rel > 0.33 ? "Fits the vibe" : "Same neighborhood";
    const tag = document.createElement("span"); tag.className = "dfit";
    tag.textContent = ` · ${g.isNew ? "New to you" : "You know them"} · ${fit}${size}`;
    a.append(nm, tag);
    const why = document.createElement("p"); why.className = "why";
    const d = state.desc;
    const emphasized = (d?.focus || []).filter(i => x.prof?.[i] > 0.3).map(i => ALL_TRAITS[i].w);
    const hits = d && x.prof ? matchedTraits(d.weights, x.prof).filter(w => !emphasized.includes(w)) : [];
    const theirs = new Set((mbCache[g.key]?.tags || []).map(([tg]) => tg));
    const shared = d ? nameTags((d.tags || []).filter(([tg]) => theirs.has(tg)), 3) : [];
    const yours = d?.many ? "your songs" : "your song", yourPoss = d?.many ? "your songs'" : "your song's";
    let closest = "";
    if (seeds.length > 1 && x.s.emb) {
      const e = x.s.emb, near = seeds.reduce((p, q) => (dot(q.emb, e) > dot(p.emb, e) ? q : p));
      closest = `Closest to "${near.title}".`;
    }
    why.textContent = [closest, emphasized.length ? `You asked for ${listWords(emphasized)}.` : "", g.producer ? `Shares a producer with ${yours}: ${g.producer}.` : "", g.listeners?.strength >= 0.15 ? `People who play ${g.listeners.seed} also play them.` : "", shared.length ? `Also tagged ${listWords(shared)}.` : "", hits.length ? `Matches ${yourPoss} ${listWords(hits)}.` : ""].filter(Boolean).join(" ");
    if (g.exploring) why.textContent += " A different sound among close matches.";
    if (x.adjustment > 0.06) why.textContent += " Your feedback on similar searches helped this pick.";
    if (!why.textContent) why.classList.add("hidden");
    const sound = document.createElement("p"); sound.className = "why";
    if (state.soundLines[g.key]) sound.textContent = state.soundLines[g.key]; else sound.classList.add("hidden");
    const meta = document.createElement("div"); meta.className = "srowmeta";
    const dig = document.createElement("button"); dig.className = "linkish dig"; dig.textContent = "Dig from here";
    dig.setAttribute("aria-label", `Dig from ${x.s.title}: search again starting from this song`);
    dig.onclick = () => digFrom(x.s);
    const more = document.createElement("button"); more.className = "moreby";
    more.setAttribute("aria-expanded", String(!!g.open));
    more.textContent = moreLabel(g);
    more.setAttribute("aria-busy", String(!!g.loading));
    more.onclick = () => toggleMoreBy(state, g);
    meta.append(more, linkRow(searchLinks(x.s), "links small"), dig, artistButton(g.key, g.name));
    const heading = document.createElement("div"); heading.className = "dheading";
    heading.append(t, a);
    txt.append(heading, why, sound, meta);
    const side = document.createElement("div"); side.className = "dside";
    side.append(thumbs(x.s), playButton(x.s));
    row.append(rank, art, txt, side);
    li.append(row);
    if (g.open) {
      const list = document.createElement("ol"); list.className = "slist morelist";
      const rest = g.songs.slice(1);
      if (!rest.length && !g.loading) {
        const none = document.createElement("li"); none.className = "hint"; none.textContent = g.loadFailed ? "Couldn’t load tracks. Close and reopen to retry." : `No other songs by ${g.name} fit this vibe closely enough.`; list.append(none);
      }
      const hi = g.songs[0]?.score ?? 0, lo = g.songs.at(-1)?.score ?? 0;
      rest.forEach((y) => {
        const r = document.createElement("li"); r.className = "srow";
        const st = document.createElement("div"); st.className = "stxt";
        const tt = document.createElement("div"); tt.className = "t"; tt.textContent = y.s.title;
        const r2 = hi === lo ? 1 : (y.score - lo) / (hi - lo);
        const sub = document.createElement("div"); sub.className = "smeta"; sub.textContent = g.alternative && y === rest[0] ? "Better match" : r2 > 0.5 ? "Strong pick" : "Worth a listen";
        const m2 = document.createElement("div"); m2.className = "srowmeta";
        const dg = document.createElement("button"); dg.className = "linkish dig"; dg.textContent = "Dig from here";
        dg.setAttribute("aria-label", `Dig from ${y.s.title}: search again starting from this song`);
        dg.onclick = () => digFrom(y.s);
        m2.append(sub, linkRow(searchLinks(y.s), "links small"), dg);
        st.append(tt, m2);
        if (y.s.artwork) { const c = new Image(); c.loading = "lazy"; c.alt = ""; c.className = "trackArt"; c.src = y.s.artwork; r.append(c); }
        r.append(st, thumbs(y.s), playButton(y.s));
        list.append(r);
      });
      li.append(list);
    }
    if (existing) existing.replaceWith(li); else ol.append(li);
  });
}
// Listen deeper where it pays off. After the quick first pass (3 songs each), the artists whose songs most
// consistently fit the vibe probably have more that fit, so Crate hears more of theirs: the top 6 get up to 6
// songs, then the top 3 up to 9. Each artist's shown song can change if a better match turns up, and the list
// is re-ranked once at the end so the strongest artists rise.
const DEEP_TIERS = [[6, 6], [3, 9]];
function listeningPriority(g, state) {
  const seen = new Set();
  const heard = (songsByArtist().get(g.key) || []).filter(s => {
    const id = recording(s);
    if (state.exclude.has(s.id) || blocked(s) || state.recent?.tracks.has(id) || seen.has(id)) return false;
    seen.add(id);
    return true;
  })
    .map((s) => state.scorer(s).score).sort((a, b) => b - a).slice(0, 3);
  if (!heard.length) return -Infinity;
  const consistency = heard.reduce((a, b) => a + b, 0) / heard.length;
  return 0.5 * heard[0] + 0.5 * consistency + Math.min(0.35 * (state.scorer.scale ?? 1), g.adj || 0);
}
async function deepenTop(state, job) {
  for (const [n, hear] of DEEP_TIERS) {
    check(job);
    if (navigator.connection?.saveData) break;
    const scores = new Map(state.groups.map(g => [g, listeningPriority(g, state)]));
    const eligible = state.groups.filter(g => g.heard < hear && Number.isFinite(scores.get(g)) &&
      !g.exhausted && (!state.scorer.scale || scores.get(g) >= state.scorer.mean - 0.25*state.scorer.scale));
    const top = eligible.sort((a,b) => scores.get(b)-scores.get(a)).slice(0,n);
    if (!top.length) continue;
    await deepen({ ...state, groups: top, owner: state }, job, hear);
  }
  // Keep the order once someone is using the list (playing, rating, scrolling): nothing moves under their thumb.
  check(job);
  if (state.blend === "each" || state.touched) return;
  const tune = activeTune();
  state.groups.sort((a, b) => rankOf(b, state.desc, state.scorer.scale, tune) - rankOf(a, state.desc, state.scorer.scale, tune));
  renderResults(state);
}
// Anything the person does with the results counts as using the list.
function touchResults() { const st = lastSearch?.state; if (st && !$("results").classList.contains("hidden")) st.touched = true; }
["pointerdown", "keydown", "focusin"].forEach((ev) => $("results").addEventListener(ev, touchResults));
["wheel", "touchmove"].forEach((ev) => window.addEventListener(ev, touchResults, { passive: true }));
document.addEventListener("click", (e) => { if (e.target.closest?.("#player")) touchResults(); });
// More by this artist: hear more of their songs only when asked, then show the ones that fit.
async function toggleMoreBy(state, g) {
  state.touched = true;
  const current = () => lastSearch?.state === state && state.groups.includes(g);
  const paint = () => {
    if (!current()) return;
    const focused = document.activeElement;
    const restore = focused?.classList.contains("moreby") && focused.closest(".drow")?.dataset.key === g.key;
    renderResults(state, g);
    if (restore) $("resultList").children[state.groups.indexOf(g)]?.querySelector(".moreby")?.focus({preventScroll:true});
  };
  g.open = !g.open;
  if (g.open) learnFrom(g.songs[0].s,0.1,"search");
  if (!g.open || g.loading || g.heard >= MORE_HEAR) return paint();
  g.loadFailed = false;
  g.loading = true;
  paint();
  try {
    const list = await catalogFor(g, MORE_HEAR);
    if (!current() || !g.open) return;
    if (!list.length) throw new Error("Catalog unavailable");
    await listenToAll(list, { get cancelled() { return !current(); } }, { discovered:g.isNew,foundVia:"catalog" }, r => primaryArtist(r.artist) !== g.key);
    if (!current()) return;
    const fresh = groupFor(g.key, state.scorer, state.exclude, state.recent);
    if (fresh) updateGroup(g, fresh, true);
    updateStat();
  } catch (e) {
    if (current() && !isCancel(e)) g.loadFailed = true;
    if (g.loadFailed) status(`Couldn't load more by ${g.name}. Try again.`, true);
  } finally {
    g.loading = false;
    if (g.open) paint();
  }
}

/* ---------- explaining picks: the same sound traits as the breakdowns, worded by a small on-device model ---------- */
// Traits strong in both your pick and this artist's best song, ranked by the weaker of the two.
function sharedTraits(seedProf, songProf, n = 3) {
  return ALL_TRAITS.map((t, i) => ({ t, s: Math.min(seedProf[i], songProf[i]) }))
    .sort((a, b) => b.s - a.s).filter((x) => x.s > 0.3).slice(0, 8)
    .reduce((out, x) => (out.length < n && !out.some((o) => clashes(o.w, x.t.w)) ? [...out, x.t] : out), []).map((t) => t.w);
}
function soundLine(traits) {
  return traits.length ? `Sound in common: ${listWords(traits)}.` : "Similar overall sound and texture.";
}

let llmWorker = null, llmNext = 1;
const llmPending = new Map();
function askLLM(payload) {
  if (!llmWorker) {
    llmWorker = new Worker("llm-worker.js?v=48", { type: "module" });
    llmWorker.onmessage = ({ data }) => {
      if (data.type === "progress") return showProgress({ ...data, file: "llm:" + data.file });
      const p = llmPending.get(data.id);
      if (!p) return;
      llmPending.delete(data.id);
      hideProgressSoon();
      data.ok ? p.resolve(data) : p.reject(new Error(data.error));
    };
    llmWorker.onerror = (e) => { for (const p of llmPending.values()) p.reject(new Error(e.message || "The writing model failed to start.")); llmPending.clear(); };
  }
  return new Promise((resolve, reject) => {
    const id = llmNext++;
    llmPending.set(id, { resolve, reject });
    llmWorker.postMessage({ id, type: "generate", ...payload });
  });
}

function resetLLM() {
  if (llmWorker) { llmWorker.terminate(); llmWorker = null; }
  for (const p of llmPending.values()) p.reject(new Cancelled());
  llmPending.clear();
  $("modelBar").classList.add("hidden");
}
let explaining = false, explainJob = null, explainPhase = "";
$("explain").addEventListener("click", async () => {
  if (explaining || !lastSearch) return;
  const job = (explainJob = { cancelled: false });
  explaining = true; $("explain").disabled = true; $("cancelExplain").classList.remove("hidden");
  const st = $("explainStatus");
  st.classList.remove("err");
  try {
    st.textContent = "Working out what these songs share…";
    explainPhase = "tags";
    const vecs = await getTraitVecs();
    check(job);
    const stats = traitStats(vecs);
    const seedProf = profileOf(lastSearch.target, vecs, stats);
    const seedTraits = descWeights(seedProf).filter((x) => x.z > 0).slice(0, 5).map((x) => ALL_TRAITS[x.i].w);
    const items = lastSearch.state.groups.map((g) => ({ key: g.key, s: g.songs[0].s, traits: sharedTraits(seedProf, profileOf(g.songs[0].s.emb, vecs, stats)) }));

    // Always show the plain version first, so there's something useful even without the writer.
    // It goes on its own line, so each card's producer and genre notes stay.
    for (const it of items) { lastSearch.state.soundLines[it.key] = soundLine(it.traits); }
    renderResults(lastSearch.state);
    const sum = $("explainSummary");
    sum.textContent = `What stands out in your pick: ${seedTraits.slice(0, 3).join(", ")}.`;
    sum.classList.remove("hidden");

    if (phoneMode) {
      st.textContent = "These notes use shared sound traits to keep memory use low.";
      return;
    }
    const hasGPU = !!navigator.gpu;
    st.textContent = hasGPU ? "Loading the writing model (about 500 MB the first time, then it's saved)…" : "This browser can't run the writing model quickly, so it uses a smaller one. This can take a minute.";
    const lines = items.map((it) => `- ${it.s.artist} (e.g. "${it.s.title}"): ${it.traits.join(", ") || "similar overall sound"}`).join("\n");
    const messages = [
      { role: "system", content: "You describe music for a discovery app in plain, vivid language. Use ONLY the sound traits you are given. Never state facts about artists, lyrics, history, popularity, or release dates. No hype words like 'amazing' or 'perfect'." },
      { role: "user", content: `The listener started from ${lastSearch.seedLabel}. Its strongest sound traits: ${seedTraits.join(", ")}.\n\nThe closest matches and the traits they share with it:\n${lines}\n\nIn ONE sentence of under 30 words, describe the sound that ties these songs to the listener's pick. Write only the sentence.\n/no_think` },
    ];
    explainPhase = "writer";
    const res = await askLLM({ messages, hasGPU, maxTokens: 70 });
    check(job);
    const sentence = (res.text || "").replace(/<think>[\s\S]*?<\/think>/g, "").replace(/^\s*S\s*[:.\-]\s*/i, "").split("\n").map((x) => x.trim()).find((x) => x.length > 10);
    if (sentence) {
      sum.textContent = sentence.replace(/^["']|["']$/g, "");
      st.textContent = `Summary written by ${res.model.split("/")[1].replace("-ONNX", "")}, running on your device. Song notes come from Crate's sound analysis.`;
    } else {
      st.textContent = "The writing model's answer didn't come through cleanly, so these are the plain trait summaries.";
    }
  } catch (e) {
    if (isCancel(e) || job.cancelled) { st.textContent = "Cancelled."; }
    else {
      st.textContent = `Couldn't run the writing model on this device (${e.message}). The trait summaries above still apply.`;
      st.classList.add("err");
    }
  } finally { explaining = false; explainPhase = ""; $("explain").disabled = false; $("cancelExplain").classList.add("hidden"); }
});
$("cancelExplain").addEventListener("click", () => {
  if (!explaining || !explainJob) return;
  explainJob.cancelled = true;
  if (explainPhase === "tags") resetAudioWorker(); else resetLLM();
});

// Each section has its own copy of the underground control; both show and set the same value.
function summarizeTune() {
  const active = activeTune();
  const labels = TUNE.filter(t => active[t.k]).map(t => active[t.k] > 0 ? t.hi : t.lo);
  if (Number.isFinite(underMax)) labels.unshift(levelNow().label);
  for (const el of document.querySelectorAll(".summary")) {
    el.textContent = labels.join(" · ") || "No preferences set";
  }
}
let setUnderMax = null;
{
  let savedLimit = Infinity;
  try { savedLimit = Number(localStorage.getItem("crate.underMax")) || Infinity; } catch {}
  let skipped = true;
  const save = () => {
    if (!skipped) savedLimit = underMax;
    try {
      localStorage.setItem("crate.underMax", Number.isFinite(savedLimit) ? String(savedLimit) : "any");
    } catch {}
  };
  const sets = [["under", "underNum", "underLabel", "skipUnder"], ["under2", "underNum2", "underLabel2", "skipUnder2"]];
  const show = () => {
    summarizeTune();
    for (const [sl, num, lab, skip] of sets) {
      $(skip).checked = $(sl).disabled = $(num).disabled = skipped;
      $(lab).textContent = skipped ? "Off" : levelNow().label;
      $(sl).setAttribute("aria-valuetext", levelNow().label);
      if (document.activeElement !== $(sl)) $(sl).value = String(fansToSlider(underMax));
      $(sl).style.setProperty("--fill", Number($(sl).value) / 10 + "%");
      if (document.activeElement !== $(num)) $(num).value = Number.isFinite(underMax) ? underMax.toLocaleString() : "";
    }
  };
  for (const [sl, num, , skip] of sets) {
    $(skip).addEventListener("change", () => {
      skipped = $(skip).checked;
      underMax = skipped ? Infinity : savedLimit;
      save(); show();
    });
    $(sl).addEventListener("input", () => { underMax = sliderToFans(+$(sl).value); show(); save(); });
    const typed = () => {
      const raw = $(num).value.trim().toLowerCase().replace(/[, ]/g, "");
      if (!raw || raw === "any") underMax = Infinity;
      else {
        const m = raw.match(/^(\d+(?:\.\d+)?)([km]?)$/);
        if (!m) return;
        underMax = Math.max(1, Math.round(+m[1] * (m[2] === "k" ? 1e3 : m[2] === "m" ? 1e6 : 1)));
      }
      $(sl).value = String(fansToSlider(underMax));
      show(); save();
    };
    $(num).addEventListener("input", typed);
    $(num).addEventListener("change", () => { typed(); $(num).blur(); show(); });
  }
  setUnderMax = n => {
    skipped = !Number.isFinite(n);
    savedLimit = underMax = n;
    save(); show();
  };
  show();
}
