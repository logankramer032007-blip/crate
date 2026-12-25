// Deep cuts, new releases and the flowing playlist.
"use strict";

/* ---------- a shared row for the extra lists (deep cuts, flowing playlist, new releases) ---------- */
function miniRow(s, i, line2, line3) {
  const li = document.createElement("li"); li.className = "plrow";
  const num = document.createElement("span"); num.className = "snum"; num.textContent = i + 1;
  const art = document.createElement(s.artwork ? "img" : "div"); art.className = "art sm";
  if (s.artwork) { art.src = s.artwork; art.alt = ""; art.loading = "lazy"; } else art.textContent = "♪";
  const txt = document.createElement("div"); txt.className = "stxt";
  const t = document.createElement("div"); t.className = "t"; t.textContent = s.title;
  const a = document.createElement("div"); a.className = "a"; a.textContent = line2;
  txt.append(t, a);
  if (line3) { const w = document.createElement("div"); w.className = "why"; w.textContent = line3; txt.append(w); }
  txt.append(linkRow(searchLinks(s), "links small"));
  li.append(num, art, txt, thumbs(s), playButton(s));
  return li;
}

/* ---------- deep cuts: the song by an artist you know that matches best, skipping their hits ---------- */
const bareTitleKey = (t) => norm(String(t).replace(/\(.*?\)|\[.*?\]|\s-\s.*$/g, ""));
async function runDeepCuts() {
  const st = lastSearch?.state;
  if (!st?.scorer || finding || (typeof plBusy !== "undefined" && plBusy)) return;
  const job = (findJob = { cancelled: false });
  finding = true; $("cancelFind").classList.remove("hidden"); $("deepBtn").disabled = true;
  statusTarget = "deepStatus";
  startProgress("deepStatus", "deep");
  $("deepBox").classList.remove("hidden"); $("deepList").textContent = "";
  $("deepBox").scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "start" });
  try {
    if (!phoneMode) await warmUp();
    const scorer = st.scorer, mine = myArtists(), lib = songsByArtist();
    const shownIds = new Set(st.groups.flatMap((g) => shownOf(g).map((x) => x.s.id)));
    const best = (k) => Math.max(...(lib.get(k) || []).map((s) => scorer(s).score));
    // Whose catalogs to dig through: the artists you searched from, the artists you know that sound closest,
    // and the biggest names in this search's pool (their hits get played; their deep cuts don't).
    const seeds = [...st.seedKeys];
    const known = [...mine].filter((k) => !st.seedKeys.has(k) && lib.has(k)).sort((a, b) => best(b) - best(a)).slice(0, 4);
    const big = (st.pool || []).filter((g) => fans[g.key] >= 300000 && !mine.has(g.key)).slice(0, 2).map((g) => g.key);
    const keys = [...new Set([...seeds, ...known, ...big])].slice(0, 7);
    const recent = recentExclusions();
    const picks = [];
    let i = 0;
    for (const k of keys) {
      check(job);
      i++;
      const name = artistHead((lib.get(k) || [])[0]?.artist || k);
      status(`Digging for deep cuts by ${name} (${i} of ${keys.length})…`);
      let cat = [];
      try { cat = await findArtistSongs(name, 25); } catch {}
      check(job);
      // The catalogs list songs most-played first, so the first five count as the hits.
      const hits = new Set(cat.slice(0, 5).map((c) => bareTitleKey(c.title)));
      const fresh = cat.slice(5).filter((c) => !hits.has(bareTitleKey(c.title)) && !songByKey(c));
      const step = Math.max(1, Math.floor(fresh.length / 6));
      await listenToAll(fresh.filter((_, j) => j % step === 0).slice(0, 6), job, { discovered: !mine.has(k) });
      const cands = (songsByArtist().get(k) || []).filter((s) => !blocked(s) && !recent.tracks.has(recording(s)) && !st.exclude.has(s.id) && !shownIds.has(s.id) && !hits.has(bareTitleKey(s.title)));
      const top = cands.map((s) => ({ s, ...scorer(s) })).sort((a, b) => b.score - a.score)[0];
      if (top) { rememberList(st, "discover", [top.s]); picks.push({ ...top, k, name }); drawDeep(picks, st); }
    }
    status(picks.length ? `${picks.length} deep cuts: the closest match in each catalog that isn't one of the artist's well-known songs.` : "No deep cuts found for this search. Try one with artists you know well.");
    endProgress(true);
  } catch (e) {
    if (isCancel(e) || job.cancelled) status("Stopped. Showing the deep cuts found so far."); else status(e.message, true);
  } finally {
    if (findJob === job) { finding = false; $("cancelFind").classList.add("hidden"); }
    statusTarget = "findStatus"; endProgress(false); $("deepBtn").disabled = false;
  }
}
function drawDeep(picks, st) {
  const ol = $("deepList"); ol.textContent = "";
  picks.sort((a, b) => b.score - a.score).forEach((x, i) => {
    const hits = st.desc && x.prof ? matchedTraits(st.desc.weights, x.prof) : [];
    ol.append(miniRow(x.s, i, `${x.s.artist} · ${st.seedKeys.has(x.k) ? "from the artist you searched" : "a lesser-known song"}`, hits.length ? `Matches ${st.desc?.many ? "your songs'" : "your song's"} ${listWords(hits.slice(0, 3))}.` : ""));
  });
  paintButtons();
}
$("deepBtn").addEventListener("click", runDeepCuts);

/* ---------- new-release radar: recent music from artists you liked ---------- */
let radarBusy = false;
let radarCancelled = false;
$("stopRadar").onclick = () => {
  radarCancelled = true;
  $("stopRadar").disabled = true;
  $("radarStatus").textContent = "Finishing the current requests…";
};
async function runRadar() {
  if (radarBusy) return;
  const say = (m, err) => { $("radarStatus").textContent = m; $("radarStatus").classList.toggle("err", !!err); progressFrom("radarStatus", m); };
  if (finding || plBusy) return say("Wait for the search that's running to finish first.", true);
  const names = new Map();
  for (const [k, n] of Object.entries(taste.liked)) names.set(k, { name: n, why: "liked" });
  for (const g of [...(lastSearch?.state?.groups || []), ...(plState?.groups || [])]) if (!names.has(g.key)) names.set(g.key, { name: g.name, why: "results" });
  for (const key of taste.banned) names.delete(key);
  if (!names.size) return say("Like (👍) some songs in your results first, or run a search, so Crate knows whose new music to check.", true);
  radarCancelled = false; $("stopRadar").disabled = false; $("stopRadar").classList.remove("hidden");
  radarBusy = true; $("radarBtn").disabled = true; $("radarList").textContent = "";
  startProgress("radarStatus", "radar");
  const cutoff = new Date(Date.now() - 120 * 864e5).toISOString().slice(0, 10);
  const list = [...names.entries()].slice(0, 40), found = [];
  try {
    let done = 0;
    // A few artists at a time; Deezer lists each artist's releases with their dates.
    const one = async ([k, v]) => {
      const a = await deezerArtist(v.name);
      if (radarCancelled) return;
      if (a.exact) {
        try {
          const d = await jsonp(`https://api.deezer.com/artist/${a.exact.id}/albums?limit=25&output=jsonp`);
          for (const al of d.data || []) if (al.release_date >= cutoff) found.push({ k, why: v.why, artist: a.exact.name, al });
        } catch {}
      }
      done++;
      say(`Checking ${v.name} for new releases (${done} of ${list.length})…`);
    };
    for (let i = 0; i < list.length; i += 4) {
      await Promise.all(list.slice(i, i + 4).map(one));
      if (radarCancelled) return;
    }
    found.sort((a, b) => b.al.release_date.localeCompare(a.al.release_date));
    const keep = found.slice(0, 30);
    // A song from each release to play right away.
    await Promise.all(keep.map(async (r) => {
      try {
        const t = (await jsonp(`https://api.deezer.com/album/${r.al.id}/tracks?limit=1&output=jsonp`)).data?.[0];
        r.s = t ? { ...fromDeezer({ ...t, album: { title: r.al.title, cover_medium: r.al.cover_medium } }), artist: r.artist } : null;
      } catch {}
    }));
    if (radarCancelled) return;
    const ol = $("radarList");
    keep.filter(r => r.s && !blocked(r.s)).forEach((r, i) => {
      const type = { album: "Album", single: "Single", ep: "EP", compile: "Compilation" }[r.al.record_type] || "Release";
      const when = new Date(r.al.release_date + "T12:00").toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
      const from = r.al.title && bareTitleKey(r.al.title) !== bareTitleKey(r.s.title) ? ` "${r.al.title}"` : "";
      ol.append(miniRow(r.s, i, `${r.artist} · new ${type.toLowerCase()}${from} · ${when}`, r.why === "liked" ? `You liked ${r.artist} before.` : "From your latest results."));
    });
    paintButtons();
    endProgress(true);
    const count = ol.childElementCount;
    say(count ? `${count} new release${count === 1 ? "" : "s"} from the last four months. ▶ plays a song from each.` : `Nothing new in the last four months from these ${list.length} artists. Like more songs to widen the radar.`);
  } catch (e) { say(e.message, true); }
  finally { $("stopRadar").classList.add("hidden"); if (radarCancelled) say("Release check cancelled."); radarBusy = false; $("radarBtn").disabled = false; endProgress(false); }
}
$("radarBtn").addEventListener("click", runRadar);

/* ---------- flowing playlist: the picks in an order where each song leads into the next ---------- */
const flowArc = { search: "smooth", playlist: "smooth" };
function flowSongs(kind) {
  const list = kind === "search"
    ? (lastSearch?.state?.groups || []).flatMap((g) => shownOf(g).map((x) => x.s))
    : [...(plState?.shownSongs || []), ...(plState?.same || [])].map((x) => x.s);
  return [...new Map(list.map((s) => [s.id, s])).values()];
}
// Deezer knows each song's tempo; ask once per song and keep it in the library.
async function fillBpm(list) {
  await Promise.all(list.filter((s) => !s.bpm && String(s.id).startsWith("dz:")).map(async (s) => {
    try {
      const t = await jsonp(`https://api.deezer.com/track/${s.id.slice(3)}?output=jsonp`);
      if (t?.bpm > 40) { s.bpm = Math.round(t.bpm); const cur = songs.get(s.id); if (cur) await saveSong({ ...cur, bpm: s.bpm }); }
    } catch {}
  }));
}
function flowOrder(list, arc, target) {
  const energy = new Map(list.map((s) => [s.id, tuneAxis({ s }, TUNE[0])]));
  // How jarring it is to go from one song to the next: different sound, a jump in energy, a big tempo change.
  const cost = (a, b) => 4 * (1 - dot(a.emb, b.emb)) + 0.35 * Math.abs(energy.get(a.id) - energy.get(b.id))
    + (a.bpm && b.bpm ? 0.6 * Math.min(1, Math.abs(a.bpm - b.bpm) / 40) : 0);
  const path = (items, first) => {
    const left = items.filter((s) => s !== first), out = [first];
    while (left.length) { const last = out.at(-1); let bi = 0; for (let i = 1; i < left.length; i++) if (cost(last, left[i]) < cost(last, left[bi])) bi = i; out.push(left.splice(bi, 1)[0]); }
    // Then fix spots where reversing a stretch of the order makes the joins smoother.
    for (let pass = 0, better = true; better && pass < 30; pass++) {
      better = false;
      for (let i = 1; i < out.length - 1; i++) for (let j = i + 1; j < out.length; j++) {
        const before = cost(out[i - 1], out[i]) + (j + 1 < out.length ? cost(out[j], out[j + 1]) : 0);
        const after = cost(out[i - 1], out[j]) + (j + 1 < out.length ? cost(out[i], out[j + 1]) : 0);
        if (after < before - 1e-9) { out.splice(i, j - i + 1, ...out.slice(i, j + 1).reverse()); better = true; }
      }
    }
    return out;
  };
  if (arc === "smooth") {
    const first = target ? [...list].sort((a, b) => dot(target, b.emb) - dot(target, a.emb))[0] : list[0];
    return path(list, first);
  }
  // Build up / wind down: three energy levels in order, each one smooth inside, each joined to the next.
  const byE = [...list].sort((a, b) => energy.get(a.id) - energy.get(b.id));
  const third = Math.ceil(byE.length / 3);
  let tiers = [byE.slice(0, third), byE.slice(third, 2 * third), byE.slice(2 * third)].filter((t) => t.length);
  if (arc === "down") tiers = tiers.reverse();
  const out = [];
  for (const tier of tiers) {
    const prev = out.at(-1);
    const first = prev ? [...tier].sort((a, b) => cost(prev, a) - cost(prev, b))[0] : (arc === "down" ? [...tier].sort((a, b) => energy.get(b.id) - energy.get(a.id))[0] : [...tier].sort((a, b) => energy.get(a.id) - energy.get(b.id))[0]);
    out.push(...path(tier, first));
  }
  return out;
}
async function openFlow(kind) {
  const box = $(kind === "search" ? "flowS" : "flowP");
  const list = flowSongs(kind);
  if (list.length < 3) return;
  box.classList.remove("hidden"); box.textContent = "";
  const h = document.createElement("h3"); h.textContent = "Flowing playlist";
  const hint = document.createElement("p"); hint.className = "hint"; hint.textContent = "These picks in an order where each song leads into the next: similar sound, no sudden jumps in energy or tempo.";
  const ctl = document.createElement("div"); ctl.className = "flowctl";
  const ol = document.createElement("ol"); ol.className = "pllist";
  box.append(h, hint, ctl, ol);
  box.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "start" });
  ol.textContent = "Working out the order…";
  try { await getTraitVecs(); } catch {}
  await fillBpm(list);
  const target = kind === "search" ? lastSearch?.state?.target : plState?.target;
  let order = [];
  const draw = () => {
    order = flowOrder(list, flowArc[kind], target);
    ol.textContent = "";
    order.forEach((s, i) => ol.append(miniRow(s, i, s.artist, s.bpm ? `About ${s.bpm} BPM` : "")));
    ctl.querySelectorAll("[data-arc]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.arc === flowArc[kind])));
    paintButtons();
  };
  for (const [arc, label] of [["smooth", "Smooth all the way"], ["up", "Build up"], ["down", "Wind down"]]) {
    const b = document.createElement("button"); b.dataset.arc = arc; b.textContent = label;
    b.addEventListener("click", () => { flowArc[kind] = arc; draw(); });
    ctl.append(b);
  }
  const play = document.createElement("button"); play.className = "main"; play.textContent = "▶ Play first song";
  play.addEventListener("click", () => { const first = ol.querySelector("button.play"); if (first) togglePlay(first._song, first); });
  const copy = document.createElement("button"); copy.textContent = "Copy list";
  copy.addEventListener("click", async () => {
    const text = order.map((s) => `${s.title} - ${s.artist}`).join("\n");
    try { await navigator.clipboard.writeText(text); } catch { const ta = document.createElement("textarea"); ta.value = text; document.body.append(ta); ta.select(); document.execCommand("copy"); ta.remove(); }
    copy.textContent = "Copied!"; setTimeout(() => (copy.textContent = "Copy list"), 1800);
  });
  const close = document.createElement("button"); close.className = "linkish"; close.textContent = "Close";
  close.addEventListener("click", () => box.classList.add("hidden"));
  ctl.append(play, copy, close);
  draw();
}
document.querySelectorAll("[data-flow]").forEach((b) => b.addEventListener("click", () => openFlow(b.dataset.flow)));
