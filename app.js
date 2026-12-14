// Crate: sound-based music discovery that runs in the browser.
const $ = (id) => document.getElementById(id);
const MODEL_ID = "Xenova/larger_clap_music_and_speech";
const SR = 48000, CHUNK = 480000; // the model listens to 10-second clips at 48 kHz

/* ---------- small helpers ---------- */
const norm = (s = "") => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const searchLinks = (s) => {
  const q = encodeURIComponent(`${s.title} ${s.artist}`);
  return {
    apple: s.appleUrl || `https://music.apple.com/us/search?term=${q}`,
    spotify: `https://open.spotify.com/search/${q}`,
    soundcloud: `https://soundcloud.com/search/sounds?q=${q}`,
    youtube: `https://music.youtube.com/search?q=${q}`,
  };
};
const httpsOnly = (u) => (typeof u === "string" && u.startsWith("https://") ? u : "");
function dot(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; }
function unit(v) { let s = 0; for (const x of v) s += x * x; s = Math.sqrt(s) || 1; return Float32Array.from(v, (x) => x / s); }
function average(vs) {
  const out = new Float32Array(vs[0].length);
  for (const v of vs) for (let i = 0; i < v.length; i++) out[i] += v[i];
  return unit(out);
}
const toB64 = (f32) => { const b = new Uint8Array(f32.buffer.slice(0)); let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
const fromB64 = (s) => { const bin = atob(s); const b = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i); return new Float32Array(b.buffer); };

/* ---------- library storage (IndexedDB, with in-memory fallback) ---------- */
let songs = new Map();
let dbh = null;
function openDB() {
  return new Promise((res) => {
    try {
      const r = indexedDB.open("crate", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("songs", { keyPath: "id" });
      r.onsuccess = () => res(r.result);
      r.onerror = () => res(null);
    } catch { res(null); }
  });
}
function tx(mode, fn) {
  if (!dbh) return Promise.resolve();
  return new Promise((res) => {
    const t = dbh.transaction("songs", mode);
    fn(t.objectStore("songs"));
    t.oncomplete = res; t.onerror = res; t.onabort = res;
  });
}
const saveSong = (s) => { songs.set(s.id, s); return tx("readwrite", (st) => st.put(s)); };
async function loadAll() {
  if (!dbh) return;
  await new Promise((res) => {
    const r = dbh.transaction("songs").objectStore("songs").getAll();
    r.onsuccess = () => { for (const s of r.result) songs.set(s.id, s); res(); };
    r.onerror = res;
  });
}

/* ---------- the AI model, in a background worker ---------- */
let worker = null, nextId = 1;
const pending = new Map();
const fileProgress = new Map();
function getWorker() {
  if (worker) return worker;
  worker = new Worker("worker.js?v=41", { type: "module" });
  worker.onmessage = ({ data }) => {
    if (data.type === "progress") return showProgress(data);
    const p = pending.get(data.id);
    if (!p) return;
    pending.delete(data.id);
    if (data.type !== "progress") hideProgressSoon();
    data.ok ? p.resolve(data.embedding) : p.reject(new Error(data.error));
  };
  worker.onerror = (e) => { for (const p of pending.values()) p.reject(new Error(e.message || "The AI model failed to start.")); pending.clear(); };
  return worker;
}
function ask(type, payload = {}, transfer = []) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    getWorker().postMessage({ id, type, ...payload }, transfer);
  });
}
function showProgress({ loaded, total, file }) {
  if (!total) return;
  fileProgress.set(file, { loaded, total });
  let l = 0, t = 0;
  for (const v of fileProgress.values()) { l += v.loaded; t += v.total; }
  $("modelBar").classList.remove("hidden");
  $("modelText").textContent = `Loading the AI (downloads once, then it's saved on this device): ${(l / 1e6).toFixed(0)} of ${(t / 1e6).toFixed(0)} MB`;
  $("modelFill").style.width = `${Math.min(100, (l / t) * 100).toFixed(1)}%`;
}
let hideTimer;
function hideProgressSoon() { clearTimeout(hideTimer); hideTimer = setTimeout(() => $("modelBar").classList.add("hidden"), 800); }

// Start the listening AI as soon as the page opens, so the first click isn't a silent 20-30 second wait.
let warm = null;
function warmUp() {
  if (!warm) {
    $("modelBar").classList.remove("hidden");
    $("modelText").textContent = "Getting the listening AI ready…";
    warm = ask("load").then(() => { $("modelBar").classList.add("hidden"); }).catch(() => { $("modelText").textContent = "The listening AI couldn't start in this browser. Try Chrome or Edge."; });
  }
  return warm;
}

// Cancelling: stop the AI right away by shutting its worker down, then start a fresh one in the background.
class Cancelled extends Error { constructor() { super("Cancelled"); this.cancelled = true; } }
const isCancel = (e) => !!(e && e.cancelled);
function check(job) { if (job && job.cancelled) throw new Cancelled(); }
function resetAudioWorker() {
  if (worker) { worker.terminate(); worker = null; }
  for (const p of pending.values()) p.reject(new Cancelled());
  pending.clear(); fileProgress.clear(); warm = null;
  $("modelBar").classList.add("hidden");
  setTimeout(warmUp, 300);
}

/* ---------- audio ---------- */
async function decodeToChunks(arrayBuffer) {
  const ctx = new OfflineAudioContext(1, 1, SR);
  const buf = await ctx.decodeAudioData(arrayBuffer);
  const n = buf.length;
  const mono = new Float32Array(n);
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < n; i++) mono[i] += d[i] / buf.numberOfChannels;
  }
  if (n <= CHUNK) return [mono];
  // Previews (~30 s): two clips from the middle. Full songs: three clips at 25/50/75%.
  const centers = n < SR * 40 ? [0.35, 0.65] : [0.25, 0.5, 0.75];
  return centers.map((c) => {
    const start = Math.max(0, Math.min(n - CHUNK, Math.round(n * c - CHUNK / 2)));
    return mono.slice(start, start + CHUNK);
  });
}
async function embedAudio(arrayBuffer) {
  await warmUp();
  const chunks = await decodeToChunks(arrayBuffer);
  return ask("audio", { chunks }, chunks.map((c) => c.buffer));
}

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
// One shape for songs from either catalog.
const fromApple = (r) => ({
  id: `am:${r.trackId}`, source: "apple", title: r.trackName, artist: r.artistName, album: r.collectionName || "",
  artwork: (r.artworkUrl100 || "").replace("100x100", "200x200"), previewUrl: r.previewUrl || "", appleUrl: r.trackViewUrl || "",
});
const fromDeezer = (t) => ({
  id: `dz:${t.id}`, source: "deezer", title: t.title, artist: t.artist?.name || "", album: t.album?.title || "",
  artwork: t.album?.cover_medium || "", previewUrl: t.preview || "", appleUrl: "",
});
const songKey = (c) => norm(c.title.replace(/\(.*?\)|\[.*?\]/g, "")) + "|" + norm(c.artist.split(/,|&| feat\.?| x /i)[0]);
const appleSongs = (term, limit) =>
  jsonp(`https://itunes.apple.com/search?entity=song&limit=${limit}&term=${encodeURIComponent(term)}`)
    .then((d) => (d.results || []).filter((r) => r.kind === "song" && r.previewUrl).map(fromApple)).catch(() => []);
const deezerSongs = (q, limit) =>
  jsonp(`https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=${limit}&output=jsonp`)
    .then((d) => (d.data || []).filter((t) => t.preview).map(fromDeezer)).catch(() => []);

// Search both catalogs at once, merge, drop duplicates, and rank by how well each matches what was typed.
function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}
async function searchSongs(query, limit = 8) {
  const words = norm(query).split(" ").filter((w) => w && w !== "by");
  const clean = words.join(" ");
  const [a, d] = await Promise.all([appleSongs(clean, 12), deezerSongs(clean, 12)]);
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
  return [...seen.values()].sort((x, y) => y.score - x.score).slice(0, limit).map((x) => x.c);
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
    const found = await jsonp(`https://api.deezer.com/search/artist?q=${encodeURIComponent(artist)}&limit=5&output=jsonp`);
    const hits = found.data || [];
    const hit = hits.find((x) => norm(x.name) === want) || (!apple.length ? hits[0] : null);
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

/* ---------- adding songs ---------- */
let stopFlag = false, adding = false;
function log(msg, isErr) {
  const line = document.createElement("div");
  line.textContent = msg;
  if (isErr) line.className = "err";
  $("addLog").append(line);
  $("addLog").scrollTop = $("addLog").scrollHeight;
}
$("addArtists").addEventListener("click", async () => {
  if (adding) return;
  const names = $("artists").value.split("\n").map((s) => s.trim()).filter(Boolean);
  if (!names.length) return log("Type at least one artist name.", true);
  adding = true; stopFlag = false;
  $("addArtists").disabled = true; $("stopAdd").classList.remove("hidden");
  $("addLog").textContent = "";
  let added = 0, corsHit = false;
  try {
    for (const name of names) {
      if (stopFlag) break;
      let list;
      try { list = await findArtistSongs(name, +$("perArtist").value); }
      catch (e) { log(`${name}: ${e.message}`, true); continue; }
      if (!list.length) { log(`${name}: not found on Apple Music or Deezer`, true); continue; }
      log(`${list[0].artist}: listening to ${list.length} songs…`);
      for (const r of list) {
        if (stopFlag) break;
        if (songs.has(r.id)) continue;
        try {
          const res = await fetch(r.previewUrl);
          if (!res.ok) throw new Error(`preview unavailable (${res.status})`);
          const emb = await embedAudio(await res.arrayBuffer());
          await saveSong({ ...r, emb });
          added++;
          updateStat();
        } catch (e) {
          if (stopFlag) break;
          if (e instanceof TypeError && !corsHit) {
            corsHit = true;
            log("This browser blocked downloading Apple's previews. You can still add your own music files below.", true);
            stopFlag = true;
          } else if (!(e instanceof TypeError)) log(`  ${r.title}: ${e.message}`, true);
        }
      }
    }
  } finally {
    adding = false;
    $("addArtists").disabled = false; $("stopAdd").classList.add("hidden");
    log(stopFlag && !corsHit ? `Stopped. Kept the ${added} song${added === 1 ? "" : "s"} already added.` : `Done. Added ${added} song${added === 1 ? "" : "s"}.`);
  }
});
$("stopAdd").addEventListener("click", () => {
  if (!adding) return;
  stopFlag = true;
  resetAudioWorker();
});

$("ownFiles").addEventListener("change", async (e) => {
  const files = [...e.target.files];
  if (!files.length) return;
  $("addLog").textContent = "";
  let added = 0;
  for (const f of files) {
    const base = f.name.replace(/\.[^.]+$/, "");
    const parts = base.split(/\s+-\s+/);
    // "Artist - Title" is the most common file naming pattern
    const [artist, title] = parts.length > 1 ? [parts[0], parts.slice(1).join(" - ")] : ["Unknown artist", base];
    const id = `file:${norm(base)}:${f.size}`;
    if (songs.has(id)) continue;
    log(`Listening to ${base}…`);
    try {
      const emb = await embedAudio(await f.arrayBuffer());
      await saveSong({ id, source: "file", title, artist, album: "", artwork: "", previewUrl: "", appleUrl: "", emb });
      added++; updateStat();
    } catch (err) { log(`  ${base}: couldn't read this file (${err.message})`, true); }
  }
  log(`Done. Added ${added} file${added === 1 ? "" : "s"}.`);
  e.target.value = "";
});

/* ---------- library tools ---------- */
function updateStat() {
  const n = songs.size;
  const mine = myArtists().size;
  const found = new Set([...songs.values()].filter((s) => s.discovered).map((s) => norm(s.artist))).size;
  $("libStat").textContent = n ? `${n} song${n === 1 ? "" : "s"}: ${mine} artist${mine === 1 ? "" : "s"} you listen to${found ? `, plus ${found} new artist${found === 1 ? "" : "s"} Crate discovered` : ""}.` : "No songs yet. Add some artists below to get started.";
}
$("exportLib").addEventListener("click", () => {
  const data = { app: "crate", version: 1, model: MODEL_ID, songs: [...songs.values()].map((s) => ({ ...s, emb: toB64(s.emb) })) };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: "application/json" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: "library.json" });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
});
async function importData(data) {
  if (!data || !Array.isArray(data.songs)) throw new Error("That isn't a Crate library file.");
  if (data.model && data.model !== MODEL_ID) throw new Error("That library was made with a different listening model.");
  let n = 0;
  for (const s of data.songs) {
    if (!s.id || !s.emb || songs.has(s.id)) continue;
    await saveSong({
      id: String(s.id), source: ["file", "deezer"].includes(s.source) ? s.source : "apple", title: String(s.title || ""), artist: String(s.artist || ""),
      album: String(s.album || ""), artwork: httpsOnly(s.artwork), previewUrl: httpsOnly(s.previewUrl), appleUrl: httpsOnly(s.appleUrl),
      discovered: !!s.discovered, emb: fromB64(s.emb),
    });
    n++;
  }
  return n;
}
$("importBtn").addEventListener("click", () => $("importLib").click());
$("importLib").addEventListener("change", async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  $("addLog").textContent = "";
  try { const n = await importData(JSON.parse(await f.text())); log(`Imported ${n} song${n === 1 ? "" : "s"}.`); updateStat(); }
  catch (err) { log(err.message, true); }
  e.target.value = "";
});
let clearArmed = false;
$("clearLib").addEventListener("click", async () => {
  if (!clearArmed) {
    clearArmed = true; $("clearLib").textContent = "Click again to clear everything";
    setTimeout(() => { clearArmed = false; $("clearLib").textContent = "Clear library"; }, 4000);
    return;
  }
  clearArmed = false; $("clearLib").textContent = "Clear library";
  songs.clear(); picked = []; renderPicked();
  try { Object.keys(localStorage).filter((k) => k.startsWith("crate.disc.")).forEach((k) => localStorage.removeItem(k)); } catch {}
  await tx("readwrite", (st) => st.clear());
  updateStat();
});

/* ---------- picking seed songs ---------- */
let tab = "lib", picked = [], seedFile = null;
document.querySelectorAll("[data-tab]").forEach((b) => b.addEventListener("click", () => {
  tab = b.dataset.tab;
  document.querySelectorAll("[data-tab]").forEach((x) => x.setAttribute("aria-selected", x === b));
  document.querySelectorAll("[data-panel]").forEach((p) => p.classList.toggle("hidden", p.dataset.panel !== tab));
}));
// Live predictions as you type: your library first, then Apple Music + Deezer.
let suggestSeq = 0, suggestTimer = null, suggestItems = [], suggestIndex = -1;
function suggestRow(c, label) {
  const li = document.createElement("li");
  li.setAttribute("role", "option");
  const img = document.createElement(c.artwork ? "img" : "div");
  img.className = "sart";
  if (c.artwork) { img.src = c.artwork; img.alt = ""; } else img.textContent = "♪";
  const txt = document.createElement("div"); txt.className = "stxt";
  const t = document.createElement("div"); t.className = "st"; t.textContent = c.title;
  const a = document.createElement("div"); a.className = "sa"; a.textContent = c.artist;
  txt.append(t, a);
  const tag = document.createElement("span"); tag.className = "ssrc"; tag.textContent = label;
  li.append(img, txt, tag);
  li.addEventListener("mousedown", (e) => { e.preventDefault(); chooseSuggestion(c); });
  return li;
}
function drawSuggestions(lib, online, loading) {
  const ul = $("suggest");
  ul.textContent = "";
  suggestItems = []; suggestIndex = -1;
  const libKeys = new Set(lib.map(songKey));
  for (const s of lib) { ul.append(suggestRow(s, "In your library")); suggestItems.push(s); }
  for (const c of online) {
    if (libKeys.has(songKey(c))) continue;
    ul.append(suggestRow(c, c.source === "apple" ? "Apple Music" : "Deezer")); suggestItems.push(c);
  }
  if (loading) { const li = document.createElement("li"); li.className = "shint"; li.textContent = "Searching Apple Music and Deezer…"; ul.append(li); }
  else if (!suggestItems.length) { const li = document.createElement("li"); li.className = "shint"; li.textContent = "No songs found. Check the spelling, or try just the song title."; ul.append(li); }
  ul.classList.toggle("hidden", !ul.children.length);
}
function highlight(i) {
  const rows = [...$("suggest").querySelectorAll("li[role=option]")];
  if (!rows.length) return;
  suggestIndex = (i + rows.length) % rows.length;
  rows.forEach((r, k) => r.classList.toggle("on", k === suggestIndex));
  rows[suggestIndex].scrollIntoView({ block: "nearest" });
}
$("libSearch").addEventListener("input", () => {
  const raw = $("libSearch").value.trim();
  const q = norm(raw);
  clearTimeout(suggestTimer);
  const seq = ++suggestSeq;
  if (q.length < 2) { $("suggest").classList.add("hidden"); suggestItems = []; return; }
  const lib = [...songs.values()].filter((s) => q.split(" ").every((w) => norm(`${s.title} ${s.artist}`).includes(w))).slice(0, 3);
  drawSuggestions(lib, [], true);
  suggestTimer = setTimeout(async () => {
    const online = await searchSongs(raw, 8);
    if (seq === suggestSeq) drawSuggestions(lib, online, false);
  }, 250);
});
$("libSearch").addEventListener("keydown", (e) => {
  const open = !$("suggest").classList.contains("hidden") && suggestItems.length;
  if (e.key === "ArrowDown" && open) { e.preventDefault(); highlight(suggestIndex + 1); }
  else if (e.key === "ArrowUp" && open) { e.preventDefault(); highlight(suggestIndex - 1); }
  else if (e.key === "Escape") { $("suggest").classList.add("hidden"); }
  else if (e.key === "Enter") {
    e.preventDefault();
    if (open && suggestIndex >= 0) chooseSuggestion(suggestItems[suggestIndex]);
    else $("find").click();
  }
});
$("libSearch").addEventListener("blur", () => setTimeout(() => $("suggest").classList.add("hidden"), 150));
// Picking a song adds it to your vibe (up to 5); Find blends them all.
const MAX_PICKS = 5;
let pickJobs = [];
function chooseSuggestion(c) {
  $("suggest").classList.add("hidden");
  $("libSearch").value = "";
  clearTimeout(suggestTimer); suggestSeq++;
  if (picked.length + pickJobs.length >= MAX_PICKS) return status(`You can blend up to ${MAX_PICKS} songs. Remove one (✕) to add another.`, true);
  const p = addPick(c).catch((e) => status(e.message, true)).finally(() => { pickJobs = pickJobs.filter((x) => x !== p); renderPicked(); });
  pickJobs.push(p);
  renderPicked(c);
  $("libSearch").focus();
}
// Make sure a song is in the library (listening to it if it's new) and return its id.
async function ensureSong(c, job) {
  const existing = songs.get(c.id) || [...songs.values()].find((s) => songKey(s) === songKey(c));
  if (existing) return existing.id;
  status(`Listening to "${c.title}" by ${c.artist}…`);
  const res = await fetch(c.previewUrl);
  check(job);
  if (!res.ok) throw new Error(`The preview for "${c.title}" isn't available. Try another version of it.`);
  const emb = await embedAudio(await res.arrayBuffer());
  check(job);
  await saveSong({ ...c, emb });
  updateStat();
  return c.id;
}
async function addPick(c, job) {
  const id = await ensureSong(c, job);
  check(job);
  if (!picked.includes(id)) picked.push(id);
  renderPicked();
  const n = picked.length;
  status(n === 1 ? `Added "${c.title}". Press Find, or add more songs to fine-tune the vibe.` : `${n} songs in your vibe. Press Find, or keep adding (up to ${MAX_PICKS}).`);
  return id;
}
async function addFromSearch(query, job) {
  status(`Looking up "${query}" on Apple Music and Deezer…`);
  const results = await searchSongs(query, 1);
  check(job);
  if (!results.length) throw new Error(`Couldn't find "${query}" on Apple Music or Deezer. Check the spelling, or pick from the list as you type.`);
  $("libSearch").value = "";
  return addPick(results[0], job);
}
let shownBreakdowns = "";
function renderPicked(loading) {
  if (picked.join("|") !== shownBreakdowns) { shownBreakdowns = picked.join("|"); renderBreakdowns(); }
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
    chip.textContent = `${s.title} — ${s.artist}`;
    const x = document.createElement("button");
    x.textContent = "✕"; x.setAttribute("aria-label", `Remove ${s.title}`);
    x.addEventListener("click", () => { picked = picked.filter((p) => p !== id); renderPicked(); });
    chip.append(x); box.append(chip);
  }
  if (picked.length > 1) {
    const clr = document.createElement("button"); clr.className = "clearpicks"; clr.textContent = "Clear all";
    clr.addEventListener("click", () => { picked = []; renderPicked(); });
    box.append(clr);
  }
}
function setSeedFile(f) { if (f) { seedFile = f; $("fileName").textContent = f.name; } }
$("seedFile").addEventListener("change", (e) => setSeedFile(e.target.files[0]));
const drop = $("fileDrop");
drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); setSeedFile(e.dataTransfer.files[0]); });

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
async function getTraitVecs() {
  if (traitVecs) return traitVecs;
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
let traitStatsCache = null;
function traitStats(vecs) {
  const n = songs.size;
  if (traitStatsCache && traitStatsCache.n === n && traitStatsCache.vecs === vecs) return traitStatsCache.stats;
  const all = [...songs.values()];
  const stats = vecs.map((tv) => {
    const xs = all.map((s) => dot(s.emb, tv));
    const mean = xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
    const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (xs.length || 1)) || 1;
    return { mean, sd };
  });
  traitStatsCache = { n, vecs, stats };
  return stats;
}
// Two views mixed: how this song compares with every other song on a trait, and which traits in a
// category (say, which style) fit this song best. Either alone gets fooled; together they're steadier.
const CAT_IDX = CATS.map((c) => ALL_TRAITS.map((t, i) => i).filter((i) => ALL_TRAITS[i].c === c));
function profileOf(emb, vecs, stats) {
  const raw = vecs.map((tv) => dot(emb, tv));
  const out = new Array(raw.length);
  for (const idx of CAT_IDX) {
    const r = idx.map((i) => raw[i]);
    const m = r.reduce((a, b) => a + b, 0) / r.length;
    const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / r.length) || 1;
    for (const i of idx) out[i] = 0.6 * ((raw[i] - stats[i].mean) / stats[i].sd) + 0.4 * ((raw[i] - m) / sd);
  }
  return out;
}

// Measured straight from the audio: tempo, loudness, how much it swings between quiet and loud.
async function decodeMono(arrayBuffer) {
  const ctx = new OfflineAudioContext(1, 1, SR);
  const buf = await ctx.decodeAudioData(arrayBuffer);
  const n = buf.length, mono = new Float32Array(n);
  for (let c = 0; c < buf.numberOfChannels; c++) { const d = buf.getChannelData(c); for (let i = 0; i < n; i++) mono[i] += d[i] / buf.numberOfChannels; }
  return mono;
}
function measureAudio(mono) {
  const hop = 512, win = 1024, fps = SR / hop;
  const frames = Math.max(0, Math.floor((mono.length - win) / hop));
  if (frames < fps * 5) return null;
  const db = new Float32Array(frames);
  let total = 0;
  for (let k = 0; k < frames; k++) {
    let e = 0; const o = k * hop;
    for (let i = 0; i < win; i++) e += mono[o + i] * mono[o + i];
    total += e; db[k] = 10 * Math.log10(e / win + 1e-10);
  }
  const loud = 10 * Math.log10(total / (frames * win) + 1e-10);
  const sorted = [...db].filter((x) => x > -60).sort((a, b) => a - b);
  const pct = (p) => sorted[Math.floor(p * (sorted.length - 1))] ?? -60;
  const swing = pct(0.95) - pct(0.1);
  // Tempo: how regularly the volume jumps (onsets) repeat.
  const on = new Float32Array(frames);
  for (let k = 1; k < frames; k++) on[k] = Math.max(0, db[k] - db[k - 1]);
  const mean = on.reduce((a, b) => a + b, 0) / frames;
  for (let k = 0; k < frames; k++) on[k] -= mean;
  const ac = (lag) => { let s = 0; for (let k = lag; k < frames; k++) s += on[k] * on[k - lag]; return s; };
  let best = 0, bestLag = 0;
  for (let lag = Math.round(fps * 60 / 190); lag <= Math.round(fps * 60 / 60); lag++) {
    const bpm = 60 * fps / lag;
    const w = Math.exp(-0.5 * (Math.log2(bpm / 115) / 0.9) ** 2); // gentle preference for common tempos
    const v = ac(lag) * w;
    if (v > best) { best = v; bestLag = lag; }
  }
  const bpm = bestLag ? Math.round(60 * fps / bestLag) : null;
  return { bpm, loud: Math.round(loud), swing: Math.round(swing) };
}

// Deezer preview links expire after a while; ask Deezer for a fresh one when that happens.
async function freshPreview(s) {
  if (!String(s.id).startsWith("dz:")) return s.previewUrl;
  try {
    const t = await jsonp(`https://api.deezer.com/track/${s.id.slice(3)}?output=jsonp`);
    if (t && t.preview) {
      const cur = songs.get(s.id);
      if (cur) await saveSong({ ...cur, previewUrl: t.preview });
      s.previewUrl = t.preview;
      return t.preview;
    }
  } catch {}
  return s.previewUrl;
}
async function fetchPreview(s) {
  let res = s.previewUrl ? await fetch(s.previewUrl).catch(() => null) : null;
  if (!res || !res.ok) { const u = await freshPreview(s); res = u ? await fetch(u).catch(() => null) : null; }
  return res && res.ok ? res.arrayBuffer() : null;
}
/* Real-world facts, so the breakdown isn't only the listening AI's guess. */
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
async function mbArtist(name, curated = false) {
  const key = primaryArtist(name);
  const hit = mbCache[key];
  if (hit && (!curated || hit.cur)) return hit;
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
  const out = { tags: raw.map(([t, c]) => [t, Math.round((c / top) * 100) / 100]), begin: a?.["life-span"]?.begin ? +a["life-span"].begin.slice(0, 4) : null, cur };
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
      if (dz?.preview) {
        const res = await fetch(dz.preview);
        if (res.ok) out.emb = await embedAudio(await res.arrayBuffer());
      }
    }
    if (dz) { const t = await jsonp(`https://api.deezer.com/track/${dz.id}?output=jsonp`); if (t?.bpm > 40) out.bpm = Math.round(t.bpm); }
    if (String(s.id).startsWith("dz:")) {
      const r = await jsonp(`https://itunes.apple.com/search?entity=song&limit=8&term=${encodeURIComponent(`${s.title} ${primaryArtist(s.artist)}`)}`);
      const a = (r.results || []).find((x) => x.previewUrl && songKey(fromApple(x)) === songKey(s));
      if (a) { const res = await fetch(a.previewUrl); if (res.ok) out.emb = await embedAudio(await res.arrayBuffer()); }
    }
  } catch (e) { if (isCancel(e)) throw e; }
  return out;
}
// Genre and year from Apple, when the song is in their catalog.
async function songMeta(s) {
  if (s.genre !== undefined) return s;
  try {
    const r = await jsonp(`https://itunes.apple.com/search?entity=song&limit=8&term=${encodeURIComponent(`${s.title} ${primaryArtist(s.artist)}`)}`);
    const hits = (r.results || []).filter((x) => songKey({ title: x.trackName, artist: x.artistName }) === songKey(s) && x.releaseDate)
      .sort((a, b) => a.releaseDate.localeCompare(b.releaseDate));
    const hit = hits[0];
    return { ...s, genre: hit?.primaryGenreName || "", year: hit?.releaseDate ? hit.releaseDate.slice(0, 4) : "" };
  } catch { return { ...s, genre: "", year: "" }; }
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
    const truth = s.source === "file" ? { tags: [], begin: null } : await mbArtist(primaryArtist(s.artist) === norm(s.artist) ? s.artist : s.artist.split(/,|&| feat\.?| ft\.?| x | with /i)[0].trim(), true);
    const vecs = await getTraitVecs();
    const stats = traitStats(vecs);
    const profile = profileOf(s.emb, vecs, stats);
    let m = s.measure || null;
    if (!m) {
      try {
        const buf = audioSource ? await audioSource.arrayBuffer() : await fetchPreview(s);
        if (buf) m = measureAudio(await decodeMono(buf));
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
function renderBreakdowns() {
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
  if (!b.review) {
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

/* ---------- results: 10 artists that fit the vibe, each with their songs ranked ---------- */
const ARTISTS = 10, SONGS_MAX = 4, SONGS_TO_HEAR = 6;
// Only keep an artist's songs that match the vibe almost as well as their best one (up to 4; often fewer).
const SONG_GAP = 0.04;
const primaryArtist = (name) => norm(String(name).split(/,|&| feat\.?| ft\.?| x | with /i)[0]);
function myArtists() {
  return new Set([...songs.values()].filter((s) => !s.discovered).map((s) => primaryArtist(s.artist)));
}
// "Will they like it?" = mostly how close it sounds to the song given, plus a little of the person's overall taste.
// "Will they like it?" = how close it sounds to your songs, how well it fits their description,
// plus a little of your overall taste. Each part is put on the same scale before mixing.
function makeScorer(target, exclude, desc, targets = null) {
  // With a playlist: half how close a song is to the playlist overall, half how close it is to the
  // three playlist songs it sounds most like, so mixed playlists get fits for each side.
  const near3 = (e) => { const d = targets.map((t) => dot(t, e)).sort((a, b) => b - a); const k = Math.min(3, d.length); let x = 0; for (let i = 0; i < k; i++) x += d[i]; return x / k; };
  const simOf = targets && targets.length > 1 ? (e) => 0.5 * dot(target, e) + 0.5 * near3(e) : (e) => dot(target, e);
  const all = [...songs.values()];
  const mineSongs = all.filter((s) => !s.discovered && !exclude.has(s.id));
  const taste = mineSongs.length ? average(mineSongs.map((s) => s.emb)) : null;
  const spread = (xs) => { const m = xs.reduce((a, b) => a + b, 0) / (xs.length || 1); return { m, sd: Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length || 1)) || 1 }; };
  const profs = new Map();
  const profFor = (s) => { if (!desc) return null; let p = profs.get(s.id); if (!p) { p = profileOf(s.emb, desc.vecs, desc.stats); profs.set(s.id, p); } return p; };
  const A = spread(all.map((s) => simOf(s.emb)));
  const T = taste ? spread(all.map((s) => dot(taste, s.emb))) : null;
  const D = desc ? spread(all.map((s) => descScoreOf(desc.weights, profFor(s)))) : null;
  const X = desc?.textEmb ? spread(all.map((s) => dot(desc.textEmb, s.emb))) : null;
  const avoidOf = (e) => Math.max(...desc.avoid.map((a) => dot(a, e)));
  const V = desc?.avoid?.length ? spread(all.map((s) => avoidOf(s.emb))) : null;
  const scorer = (s) => {
    const sim = simOf(s.emb);
    const za = (sim - A.m) / A.sd;
    const zt = taste ? (dot(taste, s.emb) - T.m) / T.sd : 0;
    const prof = profFor(s);
    const zd = desc ? (descScoreOf(desc.weights, prof) - D.m) / D.sd : 0;
    const zx = X ? (dot(desc.textEmb, s.emb) - X.m) / X.sd : zd;
    // Sound match 40%, fits the breakdown 30%, matches the written description 20%, your taste 10%.
    const zv = V ? (avoidOf(s.emb) - V.m) / V.sd : 0;
    const mix = (desc ? 0.4 * za + 0.3 * zd + 0.2 * zx + 0.1 * zt : (taste ? 0.85 * za + 0.15 * zt : za)) - 0.25 * zv;
    return { sim, prof, fit: desc ? (zd + zx) / 2 : 0, score: A.m + A.sd * mix };
  };
  scorer.scale = A.sd; scorer.mean = A.m;
  return scorer;
}
function groupFor(key, scorer, exclude) {
  const list = [...songs.values()].filter((s) => !exclude.has(s.id) && primaryArtist(s.artist) === key)
    .map((s) => ({ s, ...scorer(s) })).sort((a, b) => b.score - a.score);
  if (!list.length) return null;
  const names = {};
  list.forEach((x) => (names[x.s.artist.split(/,|&| feat\.?| ft\.?| x | with /i)[0].trim()] = (names[x.s.artist.split(/,|&| feat\.?| ft\.?| x | with /i)[0].trim()] || 0) + 1));
  const name = Object.entries(names).sort((a, b) => b[1] - a[1])[0][0];
  const best = list[0].score;
  const keep = list.filter((x, i) => i === 0 || x.score >= best - SONG_GAP).slice(0, SONGS_MAX);
  const top = list.slice(0, 2);
  return { key, name, songs: keep, heard: list.length, score: top.reduce((a, x) => a + x.score, 0) / top.length, fit: top.reduce((a, x) => a + (x.fit || 0), 0) / top.length };
}
async function pickArtists(target, exclude, seedKeys, lvl = ANY, desc = null, skip = new Set(), n = ARTISTS, targets = null) {
  const mine = myArtists(), scorer = makeScorer(target, exclude, desc, targets);
  const ARTISTS_WANTED = n, CHECK = Math.max(18, n + 6);
  const keys = [...new Set([...songs.values()].filter((s) => !exclude.has(s.id)).map((s) => primaryArtist(s.artist)))]
    .filter((k) => k && !seedKeys.has(k) && !skip.has(k));
  // Artists you've already been shown slide down a bit each time, so repeat searches bring new names.
  // Sharing a producer with your songs is a strong hint of the same niche: a solid push up the list.
  const rank = (g) => g.score + (g.adj || 0) + (g.producer ? scorer.scale * 0.5 : 0) - (g.isNew ? scorer.scale * 0.35 * Math.min(3, shownBefore[g.key] || 0) : 0);
  const groups = keys.map((k) => groupFor(k, scorer, exclude)).filter(Boolean).map((g) => ({ ...g, isNew: !mine.has(g.key), producer: desc?.producers?.get(g.key) || null }))
    .sort((a, b) => rank(b) - rank(a));
  let fresh = groups.filter((g) => g.isNew);
  // Drop artists that clash with the description, as long as enough others are left.
  if (desc) {
    const fits = fresh.filter((g) => g.producer || g.fit > -0.15);
    if (fits.length >= ARTISTS_WANTED + 3) fresh = fits;
  }
  // Same general sound means the same kind of music: check the top candidates' genre tags (and era)
  // against your song's, push matches up, and drop the ones with nothing in common.
  if (desc?.tags?.length && fresh.length) {
    const top = fresh.slice(0, CHECK);
    let k = 0;
    for (const g of top) {
      if (!mbCache[g.key]) { k++; status(`Checking what kind of music each match is (${k})…`); }
      const info = await mbArtist(g.name);
      g.genre = genreSim(desc.tags, info.tags);
      g.era = info.begin && desc.year ? Math.abs(info.begin - desc.year) : null;
    }
    const bonus = (g) => (g.genre == null ? 0 : 1.4 * (g.genre - 0.3)) - (g.era != null && g.era > 25 ? 0.5 : 0);
    for (const g of top) g.adj = scorer.scale * bonus(g);
    const keep = top.filter((g) => g.producer || g.genre == null || g.genre >= 0.1);
    fresh = (keep.length >= ARTISTS_WANTED ? keep : top).concat(fresh.slice(CHECK)).sort((a, b) => rank(b) - rank(a));
  }
  let shortBy = 0;
  if (lvl.max !== Infinity) {
    await lookupFans(fresh.slice(0, ARTISTS_WANTED + 15).map((g) => g.name));
    const fit = fresh.filter((g) => fitsLevel(g.key, lvl));
    shortBy = Math.max(0, ARTISTS_WANTED - fit.length);
    // Not enough at this level yet: fill with the smallest of the rest, so there's still something to hear.
    const rest = fresh.filter((g) => !fit.includes(g)).sort((a, b) => (fans[a.key] ?? 9e9) - (fans[b.key] ?? 9e9));
    fresh = [...fit, ...rest.slice(0, shortBy)];
  }
  // New artists first; only fall back to artists you know if there aren't 10 new ones yet.
  const out = fresh.slice(0, ARTISTS_WANTED);
  for (const g of groups) { if (out.length >= ARTISTS_WANTED) break; if (!g.isNew) out.push(g); }
  return { groups: out.sort((a, b) => rank(b) - rank(a)), scorer, shortBy };
}
// Listen to more songs by each chosen artist, re-ranking their lists as new songs come in.
async function deepen(state, job, hear = SONGS_TO_HEAR) {
  const { groups, scorer, exclude } = state;
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    if (g.heard >= hear) continue;
    check(job);
    status(`Listening to more songs by ${g.name} (${i + 1} of ${groups.length})… Cancel to stop here.`);
    let list = [];
    try { list = await findArtistSongs(g.name, hear); } catch {}
    check(job);
    for (const r of list) {
      check(job);
      if (songs.has(r.id) || primaryArtist(r.artist) !== g.key) continue;
      try {
        const res = await fetch(r.previewUrl);
        check(job);
        if (!res.ok) continue;
        const emb = await embedAudio(await res.arrayBuffer());
        check(job);
        await saveSong({ ...r, discovered: g.isNew, emb });
      } catch (e) { if (isCancel(e)) throw e; }
    }
    const fresh = groupFor(g.key, scorer, exclude);
    if (fresh) Object.assign(g, { songs: fresh.songs, heard: fresh.heard, score: fresh.score });
    (state.render || renderResults)(state);
    updateStat();
  }
}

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
const noteFans = (name, n) => { if (Number.isFinite(n)) { fans[primaryArtist(name)] = n; } };
async function lookupFans(names) {
  const missing = [...new Set(names)].filter((n) => !(primaryArtist(n) in fans)).slice(0, 25);
  await Promise.all(missing.map(async (name) => {
    try {
      const d = await jsonp(`https://api.deezer.com/search/artist?q=${encodeURIComponent(name)}&limit=5&output=jsonp`);
      const hit = (d.data || []).find((a) => primaryArtist(a.name) === primaryArtist(name));
      fans[primaryArtist(name)] = hit ? hit.nb_fan : -1; // -1 = unknown size
    } catch {}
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
    if (done) continue;
    check(job);
    let related = [];
    try {
      status(`Finding artists related to ${artist}…`);
      const found = await jsonp(`https://api.deezer.com/search/artist?q=${encodeURIComponent(artist)}&limit=5&output=jsonp`);
      const list = found.data || [];
      const hit = list.find((a) => norm(a.name) === norm(artist)) || list[0];
      if (!hit) continue;
      const rel = await jsonp(`https://api.deezer.com/artist/${hit.id}/related?limit=40&output=jsonp`);
      let pool = rel.data || [];
      pool.forEach((a) => noteFans(a.name, a.nb_fan));
      if (lvl.max !== Infinity && pool.filter((a) => a.nb_fan <= lvl.max).length < 8) {
        // Not enough small artists one step away: look at who's related to the smallest of them.
        status(`Digging deeper for smaller artists like ${artist}…`);
        for (const a of [...pool].sort((x, y) => x.nb_fan - y.nb_fan).slice(0, 4)) {
          check(job);
          try {
            const more = await jsonp(`https://api.deezer.com/artist/${a.id}/related?limit=40&output=jsonp`);
            (more.data || []).forEach((b) => noteFans(b.name, b.nb_fan));
            pool = pool.concat(more.data || []);
          } catch {}
        }
      }
      saveFans();
      related = [...new Map(pool.filter((a) => a.nb_fan <= lvl.max).map((a) => [norm(a.name), a])).values()]
        .map((a) => a.name).filter((n) => !mine.has(primaryArtist(n)) && primaryArtist(n) !== primaryArtist(artist));
      check(job);
    } catch (e) { if (isCancel(e)) throw e; continue; } // discovery is a bonus; never block the search on it
    const have = new Set([...songs.values()].map((s) => norm(s.artist)));
    const todo = related.filter((n) => !have.has(norm(n))).slice(0, perSeed);
    let k = 0;
    for (const name of todo) {
      check(job);
      k++;
      status(`Discovering new artists like ${artist}: listening to ${name} (${k} of ${todo.length})…`);
      try {
        const list = await findArtistSongs(name, songsPer);
        for (const r of list) {
          check(job);
          if (songs.has(r.id)) continue;
          const res = await fetch(r.previewUrl);
          check(job);
          if (!res.ok) continue;
          const emb = await embedAudio(await res.arrayBuffer());
          await saveSong({ ...r, discovered: true, emb });
        }
        updateStat();
      } catch (e) { if (isCancel(e)) throw e; }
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
    if (!k || have.has(k) || mine.has(k) || seen.has(k) || !t.preview) continue;
    seen.add(k); todo.push(t);
    if (todo.length >= max) break;
  }
  let n = 0;
  for (const t of todo) {
    check(job);
    n++;
    status(`${label}: listening to ${t.artist.name} (${n} of ${todo.length})…`);
    try {
      const res = await fetch(t.preview);
      check(job);
      if (!res.ok) continue;
      const emb = await embedAudio(await res.arrayBuffer());
      check(job);
      await saveSong({ ...fromDeezer(t), discovered: true, emb });
    } catch (e) { if (isCancel(e)) throw e; }
  }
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
  for (const q of queries) {
    check(job);
    status(`Searching playlists for "${q}"…`);
    try {
      const pl = await jsonp(`https://api.deezer.com/search/playlist?q=${encodeURIComponent(q)}&limit=3&output=jsonp`);
      for (const p of (pl.data || []).slice(0, 2)) {
        const tr = await jsonp(`https://api.deezer.com/playlist/${p.id}/tracks?limit=60&output=jsonp`);
        for (const t of tr.data || []) {
          const k = primaryArtist(t.artist?.name || "");
          if (!k || !t.preview) continue;
          counts.set(k, (counts.get(k) || 0) + 1);
          if (!byArtist.has(k)) byArtist.set(k, t);
        }
      }
    } catch (e) { if (isCancel(e)) throw e; }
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
async function discoverByProducers(seeds, job, lvl, max = 8) {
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
  const todo = cands.filter(([key]) => !have.has(key)).slice(0, max);
  let n = 0;
  for (const [, v] of todo) {
    check(job);
    n++;
    status(`Same producer: listening to ${v.name}, who also worked with ${v.producer} (${n} of ${todo.length})…`);
    try {
      for (const r of await findArtistSongs(v.name, 2)) {
        check(job);
        if (songs.has(r.id)) continue;
        const res = await fetch(r.previewUrl);
        if (!res.ok) continue;
        const emb = await embedAudio(await res.arrayBuffer());
        check(job);
        await saveSong({ ...r, discovered: true, emb });
      }
    } catch (e) { if (isCancel(e)) throw e; }
  }
  updateStat();
  return { links: new Map([...links].map(([key, v]) => [key, v.producer])), credits };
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
      const found = await jsonp(`https://api.deezer.com/search/artist?q=${encodeURIComponent(g.name)}&limit=5&output=jsonp`);
      const hit = (found.data || []).find((a) => primaryArtist(a.name) === g.key) || (found.data || [])[0];
      if (!hit) continue;
      const rel = await jsonp(`https://api.deezer.com/artist/${hit.id}/related?limit=20&output=jsonp`);
      for (const a of rel.data || []) { noteFans(a.name, a.nb_fan); if (a.nb_fan <= lvl.max) pool.push(a); }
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
    try {
      const list = await findArtistSongs(name, 1);
      for (const r of list) {
        check(job);
        if (songs.has(r.id)) continue;
        const res = await fetch(r.previewUrl);
        if (!res.ok) continue;
        const emb = await embedAudio(await res.arrayBuffer());
        check(job);
        await saveSong({ ...r, discovered: true, emb });
      }
    } catch (e) { if (isCancel(e)) throw e; }
  }
  updateStat();
  return names.length;
}
// Method 5: remember who you've been shown, so repeat searches surface new artists.
let shownBefore = {};
try { shownBefore = JSON.parse(localStorage.getItem("crate.shown")) || {}; } catch {}
function noteShown(groups) {
  for (const g of groups) shownBefore[g.key] = (shownBefore[g.key] || 0) + 1;
  try { localStorage.setItem("crate.shown", JSON.stringify(shownBefore)); } catch {}
}

/* ---------- searching ---------- */
let statusTarget = "findStatus"; // the playlist section points this at its own status line while it works
const status = (m, err) => { const el = $(statusTarget); el.textContent = m; el.classList.toggle("err", !!err); progressFrom(statusTarget, m); };

/* ---------- loading bars ---------- */
// Each search moves through known steps. Each step owns a slice of the bar, and "(3 of 10)" fills that slice.
const STEPS = {
  find: [
    [/^Looking up "|^Listening to "|^Finishing the songs|^Listening to your file/, 0, 6],
    [/^Reading your (song|songs|file|description)/, 6, 14],
    [/^Looking up who produced/, 14, 18], [/^Same producer:/, 18, 28],
    [/^Finding artists related|^Digging deeper/, 28, 32], [/^Discovering new artists like/, 32, 50],
    [/^Searching playlists for/, 50, 54], [/^Checking how big/, 54, 56], [/^Finding artists that fit the description/, 56, 68],
    [/^Matching songs against/, 68, 70], [/^Checking what kind of music/, 70, 78],
    [/^Following the trail from/, 78, 80], [/^Following the trail:/, 80, 88],
    [/^Listening to more songs by/, 88, 99],
  ],
  playlist: [
    [/^Getting started|^Opening the|^Reading|^Asking|^Looking up the playlist/, 0, 3],
    [/^Listening to your playlist/, 3, 46], [/^Reading the playlist's genres/, 46, 50],
    [/^Looking up who produced/, 50, 53], [/^Same producer:/, 53, 59],
    [/^Finding artists related|^Digging deeper/, 59, 61], [/^Discovering new artists like/, 61, 70],
    [/^Searching playlists for/, 70, 72], [/^Checking how big/, 72, 73], [/^Finding artists that fit the description/, 73, 80],
    [/^Matching songs against/, 80, 81], [/^Checking what kind of music/, 81, 85],
    [/^Following the trail from/, 85, 86], [/^Following the trail:/, 86, 89],
    [/^Listening to more by artists on your playlist/, 89, 94], [/^Listening to more songs by/, 94, 99],
  ],
  newlist: [
    [/^Reading your notes/, 0, 4], [/^Finding artists related|^Digging deeper/, 4, 8], [/^Discovering new artists like/, 8, 45],
    [/^Checking how big/, 45, 47], [/^Checking what kind of music/, 47, 55], [/^Listening to more songs by/, 55, 99],
  ],
};
let prog = null;
function drawProgress(p) {
  for (const id of p.bars) {
    const el = $(id); if (!el) continue;
    el.classList.remove("hidden");
    el.querySelector("i").style.width = p.val + "%";
    el.querySelector("b").textContent = Math.round(p.val) + "%";
    el.setAttribute("aria-valuenow", String(Math.round(p.val)));
  }
}
function startProgress(statusId, flow, extra = null) {
  if (prog) endProgress(false);
  prog = { statusId, flow, val: 1, bars: [statusId + "Bar", extra?.bar].filter(Boolean), mirror: extra?.msg || null };
  drawProgress(prog);
}
function progressFrom(statusId, m) {
  if (!prog || prog.statusId !== statusId) return;
  if (prog.mirror && $(prog.mirror)) $(prog.mirror).textContent = m;
  for (const [re, lo, hi] of STEPS[prog.flow]) {
    if (!re.test(m)) continue;
    const of = m.match(/\((\d+) of (\d+)\)/), one = m.match(/\((\d+)\)…/);
    const frac = of ? (of[1] - 1) / Math.max(1, of[2]) : one ? Math.min(0.95, (one[1] - 1) / 18) : 0;
    prog.val = Math.max(prog.val, Math.min(99, lo + (hi - lo) * frac));
    drawProgress(prog);
    break;
  }
}
function endProgress(ok) {
  if (!prog) return;
  const p = prog; prog = null;
  for (const id of p.bars) {
    const el = $(id); if (!el) continue;
    if (ok) { el.querySelector("i").style.width = "100%"; el.querySelector("b").textContent = "Done"; setTimeout(() => { if (!prog || !prog.bars.includes(id)) el.classList.add("hidden"); }, 900); }
    else el.classList.add("hidden");
  }
}
let finding = false, findJob = null, findRun = null;
$("find").addEventListener("click", async () => {
  if (typeof plBusy !== "undefined" && plBusy) return status("The playlist search is still running. Wait for it to finish, or cancel it, first.", true);
  // A new search while one is running replaces it: stop the old one first.
  if (finding && findJob) {
    findJob.cancelled = true;
    resetAudioWorker();
    try { await findRun; } catch {}
  }
  let done;
  findRun = new Promise((r) => (done = r));
  let target, exclude = new Set(), descProfile = null, descTags = [], descYear = null;
  const job = (findJob = { cancelled: false });
  finding = true; $("cancelFind").classList.remove("hidden");
  startProgress("findStatus", "find");
  let prodLinks = null, prodCredits = [];
  clearTimeout(suggestTimer); suggestSeq++; $("suggest").classList.add("hidden"); // drop any late suggestions
  try {
    if (tab === "lib") {
      // Text still in the search box means the person wants that song: use it, not an older pick.
      if (pickJobs.length) { status("Finishing the songs you added…"); await Promise.allSettled(pickJobs); check(job); }
      const typed = $("libSearch").value.trim();
      if (typed && picked.length < MAX_PICKS) {
        const q = norm(typed);
        const hit = [...songs.values()].find((s) => norm(`${s.title} ${s.artist}`) === q || norm(s.title) === q);
        if (hit) { if (!picked.includes(hit.id)) picked.push(hit.id); renderPicked(); $("libSearch").value = ""; }
        else await addFromSearch(typed, job);
        check(job);
      }
      if (!picked.length) throw new Error("Type a song (and artist) to search from.");
      if (songs.size < 2) throw new Error("Add some artists to your library below so there are songs to compare with.");
      picked.forEach((id) => exclude.add(id));
      status(picked.length > 1 ? "Reading your songs closely…" : "Reading your song closely…");
      try {
        const bs = await Promise.all(picked.map((id) => describeSong(id)));
        descProfile = blendProfiles(bs.map((b) => b.profile));
        descTags = mergeTags(bs.map((b) => b.tags || []).filter((t) => t.length));
        const ys = bs.map((b) => b.year).filter(Boolean);
        descYear = ys.length ? Math.round(ys.reduce((a, b) => a + b, 0) / ys.length) : null;
      } catch (e) { if (isCancel(e)) throw e; }
      check(job);
      target = average(picked.map((id) => songs.get(id).emb)); // after the second clip has been heard
      ({ links: prodLinks, credits: prodCredits } = await discoverByProducers(picked.map((id) => songs.get(id)), job, levelNow()));
      check(job);
      await discoverFrom([...new Set(picked.map((id) => songs.get(id).artist))], job, levelNow());
    } else if (!songs.size) {
      throw new Error("Your library is empty. Add some artists below first.");
    } else if (tab === "file") {
      if (!seedFile) throw new Error("Choose a song file first.");
      status("Listening to your file…");
      target = await embedAudio(await seedFile.arrayBuffer());
      check(job);
      try {
        status("Reading your file closely…");
        const vecs = await getTraitVecs();
        descProfile = profileOf(target, vecs, traitStats(vecs));
        let m = null; try { m = measureAudio(await decodeMono(await seedFile.arrayBuffer())); } catch {}
        showFileBreakdown({ ...composeBreakdown({ title: seedFile.name.replace(/\.[^.]+$/, ""), artist: "your file" }, descProfile, m), profile: descProfile, title: seedFile.name, artist: "your file" });
      } catch (e) { if (isCancel(e)) throw e; }
      check(job);
    } else {
      const text = $("desc").value.trim();
      if (!text) throw new Error("Describe the sound you're after.");
      status("Reading your description…");
      target = await ask("text", { text });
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
      const sentence = [descYear && g.length ? `${Math.floor(descYear / 10) * 10}s ${g.join(", ")}` : g.join(", "),
        ...descWeights(descProfile, g.length > 0).filter((x) => x.z > 0).slice(0, 5).map((x) => ALL_TRAITS[x.i].p)].filter(Boolean).join(", ");
      let textEmb = null;
      try { status("Matching songs against the written description…"); textEmb = await ask("text", { text: sentence }); } catch (e) { if (isCancel(e)) throw e; }
      check(job);
      traitStatsCache = null;
      desc = { vecs, stats: traitStats(vecs), weights: descWeights(descProfile, descTags.length > 0), textEmb, tags: descTags, year: descYear, many: tab === "lib" && picked.length > 1, producers: prodLinks };
    }
    let { groups, scorer, shortBy } = await pickArtists(target, exclude, seedKeys, lvl, desc);
    check(job);
    if (desc && groups.length) {
      // Follow the best new matches outward, then pick again with the bigger pool.
      const added = await snowball(groups, job, lvl);
      check(job);
      if (added) { traitStatsCache = null; desc.stats = traitStats(desc.vecs); ({ groups, scorer, shortBy } = await pickArtists(target, exclude, seedKeys, lvl, desc)); }
      check(job);
    }
    noteShown(groups);
    const state = { groups, scorer, exclude, desc, target, seedKeys, lvl, skip: new Set(), isText: tab === "text" };
    lastSearch = { target, state, mode: tab, seedLabel: tab === "lib" ? picked.map((id) => `"${songs.get(id).title}" by ${songs.get(id).artist}`).join(", ") : tab === "file" ? `the file "${seedFile.name}"` : `the description "${$("desc").value.trim()}"` };
    renderResults(state);
    if (!groups.length) throw new Error("No other artists to compare yet. Add more artists below.");
    job.shown = true;
    await deepen(state, job);
    const nNew = groups.filter((g) => g.isNew).length;
    const blend = (tab === "lib" && picked.length > 1 ? `Blending ${picked.length} songs. ` : "") + (lvl.max !== Infinity ? `${lvl.label}. ` : "") +
      (shortBy ? `Only found ${ARTISTS - shortBy} artists that small so far, so the rest are the smallest close matches. ` : "");
    const prodNote = prodCredits.length ? ` Producer credits used: ${listWords([...new Set(prodCredits.map((c) => c.name))].slice(0, 4))}.` : "";
    status(nNew === groups.length ? `${blend}${groups.length} artists new to you, each with their songs ranked by how much you're likely to like them.${prodNote}` :
      `${nNew} new artists, plus ${groups.length - nNew} you know because Crate hasn't found enough new ones yet. Searching from more songs grows the pool.`);
  } catch (e) {
    if (findJob !== job) return; // replaced by a newer search; let that one report
    if ((isCancel(e) || job.cancelled) && job.shown) status("Stopped. Showing the songs Crate has listened to so far.");
    else if (isCancel(e) || job.cancelled) status("Search cancelled. Type a different song whenever you're ready.");
    else status(e.message, true);
  } finally {
    if (findJob === job) { finding = false; $("cancelFind").classList.add("hidden"); endProgress(job.shown && !job.cancelled); }
    done();
  }
});
// Show the next 10 closest artists, leaving out the ones already shown for this search.
$("moreArtists").addEventListener("click", async () => {
  if (!lastSearch || finding) return;
  const st = lastSearch.state;
  if (!st.target) return;
  st.groups.forEach((g) => st.skip.add(g.key));
  const job = (findJob = { cancelled: false });
  finding = true; $("cancelFind").classList.remove("hidden"); $("moreArtists").disabled = true;
  try {
    const { groups } = await pickArtists(st.target, st.exclude, st.seedKeys, st.lvl, st.desc, st.skip);
    if (!groups.length) { status("You've seen every artist Crate has found for this vibe. Press Find again to go looking for more.", true); return; }
    st.groups = groups;
    noteShown(groups);
    renderResults(st);
    $("results").scrollIntoView({ behavior: "smooth", block: "start" });
    job.shown = true;
    await deepen(st, job);
    status(`${groups.length} more artists for this vibe. Shown ${st.skip.size + groups.length} so far.`);
  } catch (e) {
    if (isCancel(e) || job.cancelled) status("Stopped. Showing what Crate has so far."); else status(e.message, true);
  } finally { if (findJob === job) { finding = false; $("cancelFind").classList.add("hidden"); } $("moreArtists").disabled = false; }
});
$("cancelFind").addEventListener("click", () => {
  if (!finding || !findJob) return;
  findJob.cancelled = true;
  resetAudioWorker();
  status("Cancelling…");
});

let lastSearch = null;
function linkRow(L, cls) {
  const links = document.createElement("div"); links.className = cls;
  [["apple", "Apple Music"], ["spotify", "Spotify"], ["soundcloud", "SoundCloud"], ["youtube", "YouTube Music"]].forEach(([k, label], i) => {
    const el = document.createElement("a"); el.href = L[k]; el.target = "_blank"; el.rel = "noopener"; el.textContent = label;
    if (i === 0) el.className = "first";
    links.append(el);
  });
  return links;
}
function artistLinks(name) {
  const q = encodeURIComponent(name);
  return { apple: `https://music.apple.com/us/search?term=${q}`, spotify: `https://open.spotify.com/search/${q}`, soundcloud: `https://soundcloud.com/search/people?q=${q}`, youtube: `https://music.youtube.com/search?q=${q}` };
}
function renderResults(state) {
  const ol = $("resultList");
  const keepWhy = [...ol.querySelectorAll(".acard")].map((c) => [c.dataset.key, c.querySelector(".why").textContent]);
  ol.textContent = "";
  const groups = state.groups;
  $("results").classList.toggle("hidden", !groups.length);
  $("results").dataset.filled = groups.length ? "1" : "";
  if (!keepWhy.length) { $("explainSummary").textContent = ""; $("explainSummary").classList.add("hidden"); $("explainStatus").textContent = ""; }
  const ghi = Math.max(...groups.map((g) => g.score)), glo = Math.min(...groups.map((g) => g.score));
  setTimeout(() => { renderFeedback("search"); paintButtons(); }, 0);
  groups.forEach((g, gi) => {
    const li = document.createElement("li"); li.className = "acard"; li.dataset.key = g.key;
    const head = document.createElement("div"); head.className = "ahead";
    const cover = g.songs.find((x) => x.s.artwork)?.s.artwork;
    let art;
    if (cover) { art = document.createElement("img"); art.src = cover; art.alt = ""; art.loading = "lazy"; }
    else { art = document.createElement("div"); art.textContent = "♪"; }
    art.className = "art";
    const info = document.createElement("div"); info.className = "info";
    const n = document.createElement("div"); n.className = "arank"; n.textContent = `#${gi + 1}`;
    const h = document.createElement("h3"); h.className = "aname"; h.textContent = g.name;
    const m = document.createElement("div"); m.className = "match";
    const rel = ghi === glo ? 1 : (g.score - glo) / (ghi - glo);
    const size = fans[g.key] >= 0 ? ` · ${fanText(fans[g.key])}` : "";
    m.textContent = `${g.isNew ? "New artist for you" : "An artist you know"} · ${g.genre != null && g.genre < 0.1 ? "Different style, similar sound" : rel > 0.66 ? "Fits the vibe closely" : rel > 0.33 ? "Fits the vibe" : "Same neighborhood"}${size}`;
    const why = document.createElement("p"); why.className = "why";
    const kept = keepWhy.find(([k]) => k === g.key);
    const hits = state.desc && g.songs[0]?.prof ? matchedTraits(state.desc.weights, g.songs[0].prof) : [];
    if (kept && kept[1]) why.textContent = kept[1];
    else if (hits.length || g.genre != null || g.producer) {
      const theirs = new Set((mbCache[g.key]?.tags || []).map(([t]) => t));
      const shared = nameTags((state.desc.tags || []).filter(([t]) => theirs.has(t)), 3);
      why.textContent = (g.producer ? `Shares a producer with ${state.desc.many ? "your songs" : "your song"}: ${g.producer}. ` : "") + (shared.length ? `Also tagged ${listWords(shared)}. ` : "") + (hits.length ? `Matches ${state.desc.many ? "your songs'" : "your song's"} ${listWords(hits)}.` : "");
    }
    else why.classList.add("hidden");
    info.append(n, h, m, why, linkRow(artistLinks(g.name), "links"));
    head.append(art, info);
    const list = document.createElement("ol"); list.className = "slist";
    const hi = g.songs[0]?.score ?? 0, lo = g.songs.at(-1)?.score ?? 0;
    g.songs.forEach((x, si) => {
      const row = document.createElement("li"); row.className = "srow";
      const num = document.createElement("span"); num.className = "snum"; num.textContent = si + 1;
      const txt = document.createElement("div"); txt.className = "stxt";
      const t = document.createElement("div"); t.className = "t"; t.textContent = x.s.title;
      const r2 = hi === lo ? 1 : (x.score - lo) / (hi - lo);
      const sub = document.createElement("div"); sub.className = "a";
      sub.textContent = si === 0 ? "Best pick for you" : r2 > 0.5 ? "Strong pick" : "Worth a listen";
      txt.append(t, sub, linkRow(searchLinks(x.s), "links small"));
      row.append(num, txt);
      if (x.s.previewUrl) {
        const b = document.createElement("button"); b.className = "play"; b.textContent = "▶"; b.setAttribute("aria-label", `Play ${x.s.title}`);
        b._song = x.s; b.dataset.song = x.s.id;
        b.addEventListener("click", () => togglePlay(x.s, b));
        row.append(b);
      }
      list.append(row);
    });
    li.append(head, list);
    ol.append(li);
  });
}
/* ---------- the player: full songs from YouTube's official embedded player, with the 30-second preview as a fallback ---------- */
const P = { queue: [], i: -1, mode: null, audio: null, yt: null, seq: 0, dragging: false, playing: false };
let ytIds = {};
try { ytIds = JSON.parse(localStorage.getItem("crate.yt")) || {}; } catch {}
const fmtTime = (t) => !isFinite(t) || t < 0 ? "0:00" : `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
// Find the song on YouTube (through Crate's helper) and rank the results: the artist's own channel and the
// studio version first; live takes, covers, remixes, sped-up and karaoke versions last.
async function findVideos(s) {
  if (ytIds[s.id]) return ytIds[s.id];
  let data = null;
  try {
    const r = await fetch(`${SPOTIFY_HELPER}/?yt=${encodeURIComponent(`${s.artist.split(/,| feat/i)[0]} ${s.title}`)}`);
    if (r.ok) data = await r.json();
  } catch {}
  const vids = data?.videos || [];
  if (!vids.length) return [];
  const a = norm(s.artist.split(/,|&| feat/i)[0]), t = norm(s.title.replace(/\s*[([].*?[)\]]/g, ""));
  const bad = /\b(live|cover|remix|karaoke|reaction|slowed|sped ?up|nightcore|8d|instrumental|tutorial|lesson|piano version|acoustic)\b/i;
  const score = (v) => {
    const vt = norm(v.title), ch = norm(v.channel || "");
    let x = 0;
    if (ch === a || ch === `${a} topic` || ch.replace(/vevo$/, "").trim() === a.replace(/ /g, "")) x += 4;
    else if (ch.includes(a) || vt.includes(a)) x += 1.5;
    if (vt.includes(t)) x += 2;
    if (/official (audio|music video|video)|\baudio\b/i.test(v.title)) x += 1;
    if (bad.test(v.title) && !bad.test(s.title)) x -= 4;
    if (v.secs && v.secs > 900) x -= 3; // hour-long mixes and full albums
    return x;
  };
  const ids = vids.map((v) => ({ id: v.id, x: score(v) })).filter((v) => v.x > 0).sort((p, q) => q.x - p.x).map((v) => v.id).slice(0, 4);
  ytIds[s.id] = ids;
  try { localStorage.setItem("crate.yt", JSON.stringify(ytIds)); } catch {}
  return ids;
}
let ytApi = null;
function loadYT() {
  if (ytApi) return ytApi;
  ytApi = new Promise((res, rej) => {
    if (window.YT && window.YT.Player) return res(window.YT);
    window.onYouTubeIframeAPIReady = () => res(window.YT);
    const sc = document.createElement("script"); sc.src = "https://www.youtube.com/iframe_api"; sc.onerror = () => { ytApi = null; rej(new Error("no youtube")); };
    document.head.append(sc);
  });
  return ytApi;
}
const ytHandlers = { state: null, error: null };
async function ytPlayer() {
  if (P.yt) return P.yt;
  const YT = await loadYT();
  return new Promise((res) => {
    const pl = new YT.Player("yt", {
      width: "200", height: "112",
      playerVars: { autoplay: 1, playsinline: 1, controls: 0, rel: 0, modestbranding: 1, disablekb: 1, fs: 0, iv_load_policy: 3 },
      events: {
        onReady: () => { P.yt = pl; res(pl); },
        onStateChange: (e) => ytHandlers.state && ytHandlers.state(e.data),
        onError: (e) => ytHandlers.error && ytHandlers.error(e.data),
      },
    });
  });
}
function songButtons() { return [...document.querySelectorAll("button.play")]; }
function paintButtons() {
  const cur = P.queue[P.i];
  for (const b of songButtons()) {
    const on = cur && b.dataset.song === cur.id;
    b.textContent = on && P.playing ? "❚❚" : "▶";
    b.classList.toggle("on", !!on);
  }
  $("pPlay").textContent = P.playing ? "❚❚" : "▶";
  $("pPlay").setAttribute("aria-label", P.playing ? "Pause" : "Play");
  $("pPrev").disabled = P.i <= 0 && P.pos() < 3;
  $("pNext").disabled = P.i >= P.queue.length - 1;
}
P.pos = () => P.mode === "yt" && P.yt?.getCurrentTime ? P.yt.getCurrentTime() || 0 : P.audio ? P.audio.currentTime || 0 : 0;
P.dur = () => P.mode === "yt" && P.yt?.getDuration ? P.yt.getDuration() || 0 : P.audio ? P.audio.duration || 0 : 0;
setInterval(() => {
  if (!P.mode || P.dragging) return;
  const d = P.dur(), t = P.pos();
  $("pCur").textContent = fmtTime(t); $("pDur").textContent = fmtTime(d);
  $("pSeek").value = d ? String(Math.round((t / d) * 1000)) : "0";
}, 250);
function stopAll() {
  if (P.audio) { P.audio.onended = null; P.audio.pause(); P.audio = null; }
  if (P.yt?.stopVideo) { try { P.yt.stopVideo(); } catch {} }
  ytHandlers.state = ytHandlers.error = null;
  P.mode = null; P.playing = false;
}
function showBar(s) {
  $("player").classList.remove("hidden"); document.body.classList.add("hasplayer");
  $("pTitle").textContent = s.title; $("pArtist").textContent = s.artist;
  const art = $("pArt");
  if (s.artwork) { art.src = s.artwork; art.classList.remove("hidden"); } else art.classList.add("hidden");
  $("pCur").textContent = "0:00"; $("pDur").textContent = "0:00"; $("pSeek").value = "0";
  if ("mediaSession" in navigator) {
    try { navigator.mediaSession.metadata = new MediaMetadata({ title: s.title, artist: s.artist, artwork: s.artwork ? [{ src: s.artwork, sizes: "512x512" }] : [] }); } catch {}
  }
}
// Play the song at place i in the list on screen: the full song if YouTube has it, otherwise the preview.
async function playAt(i) {
  stopAll();
  const s = P.queue[i]; if (!s) return;
  P.i = i;
  const seq = ++P.seq;
  showBar(s); $("pSrc").textContent = "Finding the full song…"; paintButtons();
  const ids = await findVideos(s);
  if (seq !== P.seq) return;
  if (ids.length && await playYT(ids, seq)) return;
  if (seq !== P.seq) return;
  playPreview(s, seq);
  const next = P.queue[i + 1]; if (next) findVideos(next); // get the next one ready
}
async function playYT(ids, seq) {
  let yt;
  try { yt = await ytPlayer(); } catch { return false; }
  if (seq !== P.seq) return true;
  for (const id of ids) {
    const r = await new Promise((res) => {
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; clearTimeout(t); res(v); } };
      ytHandlers.error = () => done("error"); // blocked from embedding, removed, or private: try the next video
      ytHandlers.state = (st) => {
        if (st === 1) { P.playing = true; done("ok"); paintButtons(); if (P.mode === "yt") $("pSrc").textContent = "Full song · from YouTube"; }
        else if (st === 2) { P.playing = false; paintButtons(); }
        else if (st === 0) { P.playing = false; paintButtons(); if (P.mode === "yt") step(1); }
      };
      // YouTube sometimes plays a short ad first. Phones may also wait for a tap before playing;
      // the song is loaded either way, and the ▶ button starts it.
      const t = setTimeout(() => done("waiting"), 7000);
      P.mode = "yt";
      $("pArt").classList.add("hidden");
      yt.loadVideoById(id);
    });
    if (seq !== P.seq) return true;
    if (r === "ok") { $("pSrc").textContent = "Full song · from YouTube"; break; }
    if (r === "waiting") { $("pSrc").textContent = "Full song · loading (YouTube may show a short ad first)"; break; }
    P.mode = null;
  }
  if (!P.mode) { $("pArt").classList.remove("hidden"); return false; }
  const next = P.queue[P.i + 1]; if (next) findVideos(next);
  return true;
}
function playPreview(s, seq) {
  P.mode = "audio";
  $("pArt").classList.remove("hidden");
  $("pSrc").textContent = "30-second preview · the full song wasn't available";
  const start = (url, retry) => {
    if (!url) { $("pSrc").textContent = "This song can't be played here. Use the links to open it."; return; }
    const a = (P.audio = new Audio(url));
    a.onplay = () => { P.playing = true; paintButtons(); };
    a.onpause = () => { P.playing = false; paintButtons(); };
    a.onended = () => { P.playing = false; if (P.audio === a) step(1); };
    a.play().catch(async () => {
      // An expired Deezer link: get a fresh one and try once more.
      if (retry && P.audio === a && seq === P.seq) { const u = await freshPreview(s); if (u && u !== url && P.audio === a) start(u, false); }
    });
  };
  start(s.previewUrl, true);
}
function pauseResume() {
  if (P.mode === "yt" && P.yt) { if (P.playing) P.yt.pauseVideo(); else P.yt.playVideo(); }
  else if (P.mode === "audio" && P.audio) { if (P.playing) P.audio.pause(); else P.audio.play().catch(() => {}); }
}
function step(d) {
  const j = P.i + d;
  if (j < 0 || j >= P.queue.length) { P.playing = false; paintButtons(); return; }
  playAt(j);
}
function togglePlay(song, btn) {
  const cur = P.queue[P.i];
  if (cur && cur.id === song.id && P.mode) return pauseResume();
  // The queue is every song in the list this button sits in, in order, so ⏭ moves through the results.
  const root = btn.closest("#results, #plResults") || document;
  P.queue = [...root.querySelectorAll("button.play")].map((b) => b._song).filter(Boolean);
  const i = P.queue.findIndex((x) => x.id === song.id);
  playAt(i < 0 ? 0 : i);
}
$("pPlay").addEventListener("click", () => { if (P.mode) pauseResume(); else if (P.queue[P.i]) playAt(P.i); });
$("pNext").addEventListener("click", () => step(1));
$("pPrev").addEventListener("click", () => { if (P.pos() > 3) { if (P.mode === "yt") P.yt.seekTo(0, true); else if (P.audio) P.audio.currentTime = 0; } else step(-1); });
$("pClose").addEventListener("click", () => { P.seq++; stopAll(); paintButtons(); $("player").classList.add("hidden"); document.body.classList.remove("hasplayer"); });
const seekEl = $("pSeek");
seekEl.addEventListener("input", () => { P.dragging = true; $("pCur").textContent = fmtTime((seekEl.value / 1000) * P.dur()); });
seekEl.addEventListener("change", () => {
  const t = (seekEl.value / 1000) * P.dur();
  if (P.mode === "yt" && P.yt) P.yt.seekTo(t, true); else if (P.audio) P.audio.currentTime = t;
  P.dragging = false;
});
if ("mediaSession" in navigator) {
  try {
    navigator.mediaSession.setActionHandler("nexttrack", () => step(1));
    navigator.mediaSession.setActionHandler("previoustrack", () => step(-1));
    navigator.mediaSession.setActionHandler("play", pauseResume);
    navigator.mediaSession.setActionHandler("pause", pauseResume);
  } catch {}
}

/* ---------- explaining picks: CLAP finds shared sound traits, a small open-source model words them ---------- */
const TAGS = [
  "breathy whispered vocals", "soulful R&B vocals", "airy falsetto vocals", "raw emotional shouted vocals",
  "soft female vocals", "soft male vocals", "layered vocal harmonies", "reverb-drenched atmospheric production",
  "sparse minimal arrangement", "warm lo-fi tape sound", "polished glossy production", "twinkly clean electric guitars",
  "distorted fuzzy guitars", "fingerpicked acoustic guitar", "soft piano", "warm synth pads", "deep 808 bass",
  "trap hi-hats", "live rock drums", "slow tempo", "fast upbeat tempo", "mid-tempo groove", "melancholic",
  "dreamy and hazy", "intimate late-night mood", "dark and moody", "nostalgic", "energetic and loud",
  "calm and relaxing", "romantic", "math rock with odd time signatures", "shoegaze wall of sound", "jazzy chords",
  "electronic beats", "bedroom pop", "indie rock", "alternative R&B", "midwest emo", "hip hop", "ambient textures",
];
let tagVecs = null;
async function getTagVecs() {
  if (!tagVecs) tagVecs = await ask("texts", { texts: TAGS });
  return tagVecs;
}
// For each tag: how strongly does this sound show it, compared with the rest of the library?
function traitProfile(vecs, stats, emb) {
  return vecs.map((tv, i) => (dot(emb, tv) - stats[i].mean) / (stats[i].sd || 1));
}
function libraryStats(vecs) {
  const all = [...songs.values()];
  return vecs.map((tv) => {
    const xs = all.map((s) => dot(s.emb, tv));
    const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
    const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length);
    return { mean, sd };
  });
}
const topTags = (profile, n) => profile.map((z, i) => ({ z, i })).sort((a, b) => b.z - a.z).slice(0, n);
function sharedTraits(seedProf, songProf) {
  // Traits strong in both: rank by the weaker of the two scores.
  return TAGS.map((t, i) => ({ t, s: Math.min(seedProf[i], songProf[i]) }))
    .sort((a, b) => b.s - a.s).slice(0, 3).filter((x) => x.s > 0).map((x) => x.t);
}
function templateReason(traits) {
  if (!traits.length) return "Similar overall sound and texture.";
  if (traits.length === 1) return `Shares the ${traits[0]}.`;
  return `Shares the ${traits.slice(0, -1).join(", ")} and ${traits.at(-1)}.`;
}

let llmWorker = null, llmNext = 1;
const llmPending = new Map();
function askLLM(payload) {
  if (!llmWorker) {
    llmWorker = new Worker("llm-worker.js?v=41", { type: "module" });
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
    const vecs = await getTagVecs();
    check(job);
    const stats = libraryStats(vecs);
    const seedProf = traitProfile(vecs, stats, lastSearch.target);
    const seedTraits = topTags(seedProf, 5).map((x) => TAGS[x.i]);
    const items = lastSearch.state.groups.map((g, n) => ({ n: n + 1, s: g.songs[0].s, traits: sharedTraits(seedProf, traitProfile(vecs, stats, g.songs[0].s.emb)) }));

    // Always show the plain version first, so there's something useful even without the writer.
    const cards = [...document.querySelectorAll("#resultList .acard")];
    items.forEach((it, k) => { const w = cards[k]?.querySelector(".why"); if (w) { w.textContent = templateReason(it.traits); w.classList.remove("hidden"); } });
    const sum = $("explainSummary");
    sum.textContent = `What stands out in your pick: ${seedTraits.slice(0, 3).join(", ")}.`;
    sum.classList.remove("hidden");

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

{
  try { const v = localStorage.getItem("crate.underMax"); if (v && v !== "any") underMax = +v || Infinity; } catch {}
  const save = () => { try { localStorage.setItem("crate.underMax", Number.isFinite(underMax) ? String(underMax) : "any"); } catch {} };
  // Each section has its own copy of the control; both set the same value.
  const sets = [["under", "underNum", "underLabel"], ["under2", "underNum2", "underLabel2"]].filter(([a]) => $(a));
  const show = () => {
    for (const [sl, num, lab] of sets) {
      $(lab).textContent = levelNow().label;
      $(sl).setAttribute("aria-valuetext", levelNow().label);
      if (document.activeElement !== $(sl)) $(sl).value = String(fansToSlider(underMax));
      if (document.activeElement !== $(num)) $(num).value = Number.isFinite(underMax) ? underMax.toLocaleString() : "";
    }
  };
  for (const [sl, num] of sets) {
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
  show();
}

/* ---------- playlist section: bring in a whole playlist, get songs that would fit on it ---------- */
const PL_SHOW = 20; // every song on the playlist is listened to; no sampling
let plBusy = false, plJob = null, plTab = "link", plState = null, plLast = null;
let playlist = null; // { name, ids: [...], missed: [...], source }
try { playlist = JSON.parse(localStorage.getItem("crate.playlist")) || null; } catch {}
const savePlaylist = () => { try { localStorage.setItem("crate.playlist", JSON.stringify(playlist)); } catch {} };

// Views: "Find by song" and "Build on a playlist".
document.querySelectorAll("[data-view]").forEach((b) => b.addEventListener("click", () => {
  document.querySelectorAll("[data-view]").forEach((x) => x.setAttribute("aria-selected", x === b));
  document.querySelectorAll("[data-viewpanel]").forEach((p) => {
    const on = p.dataset.viewpanel === b.dataset.view;
    if (p.id === "results" || p.id === "plResults") p.classList.toggle("hidden", !on || !p.dataset.filled);
    else p.classList.toggle("hidden", !on);
  });
  try { localStorage.setItem("crate.view", b.dataset.view); } catch {}
}));
document.querySelectorAll("[data-pltab]").forEach((b) => b.addEventListener("click", () => {
  plTab = b.dataset.pltab;
  document.querySelectorAll("[data-pltab]").forEach((x) => x.setAttribute("aria-selected", x === b));
  document.querySelectorAll("[data-plpanel]").forEach((p) => p.classList.toggle("hidden", p.dataset.plpanel !== plTab));
}));
$("plPaste").addEventListener("input", () => pasteInfo());
$("plLink").addEventListener("input", () => { if (spotifyIds($("plLink").value).length) { $("plPaste").value = $("plLink").value; document.querySelector('[data-pltab="paste"]').click(); pasteInfo(); } });
const plStatus = (m, err) => { $("plStatus").textContent = m; $("plStatus").classList.toggle("err", !!err); progressFrom("plStatus", m); };

// Check a pasted link right away (before any loading) and unwrap Google-style links.
function checkPlaylistLink(raw) {
  let url = String(raw || "").trim();
  if (!url) throw new Error("Paste a playlist link first.");
  const inner = findSpotifyLink(url);
  if (inner && !/^https?:\/\/(open\.spotify\.com|spotify\.link|spoti\.fi)/i.test(url)) url = inner; // a link wrapped by Google or another site
  if (!inner && /google\.[a-z.]+\/(search|url)|bing\.com\/search|duckduckgo\.com/i.test(url))
    throw new Error("That's a link to a search results page, not to the playlist itself. Click the Spotify result to open the playlist, then copy the address from your browser's address bar (it starts with open.spotify.com/playlist/). Or in Spotify: ⋯ › Share › Copy link to playlist.");
  if (/music\.apple\.com\/(?:[a-z]{2}\/)?library\//i.test(url))
    throw new Error("That's a link to the copy of the playlist in your own Apple Music library, which only you can open. To get a link anyone can open: in Apple Music, open the playlist, tap or click ⋯ › Share Playlist › Copy Link, then paste that here. It will look like music.apple.com/us/playlist/…/pl.u-….");
  if (!/spotify|deezer|music\.apple|youtube|youtu\.be|soundcloud/i.test(url))
    throw new Error("That isn't a playlist link Crate can open. Paste a Spotify (open.spotify.com/playlist/…), Apple Music (music.apple.com/…/playlist/…) or Deezer (deezer.com/playlist/…) playlist link.");
  return url;
}
/* reading playlist files */
function csvRows(text, delim) {
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
    else if (c === '"') q = true;
    else if (c === delim) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}
const firstArtist = (a) => String(a || "").split(/;|, (?=[A-Z0-9])|\s\/\s/)[0].trim();
function parsePlaylist(text, fileName = "") {
  text = text.replace(/^﻿/, "");
  const name = fileName.replace(/\.[^.]+$/, "");
  // Apple Music / iTunes XML export
  if (/<plist/i.test(text)) {
    const doc = new DOMParser().parseFromString(text, "application/xml");
    const out = [];
    const tracks = [...doc.querySelectorAll("plist > dict > dict > dict")];
    for (const d of tracks) {
      const kids = [...d.children]; const get = (k) => { const i = kids.findIndex((x) => x.tagName === "key" && x.textContent === k); return i >= 0 ? kids[i + 1]?.textContent : ""; };
      if (get("Name")) out.push({ title: get("Name"), artist: firstArtist(get("Artist")) });
    }
    const pl = doc.querySelector("plist > dict > array > dict");
    return { name: pl ? [...pl.children].find((x, i, a) => a[i - 1]?.textContent === "Name")?.textContent || name : name, items: out };
  }
  // M3U playlists
  if (/^#EXTM3U/m.test(text) || /\.m3u8?$/i.test(fileName)) {
    const out = [];
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^#EXTINF:[^,]*,(.*)$/);
      if (m) { const [a, ...t] = m[1].split(" - "); out.push(t.length ? { artist: a.trim(), title: t.join(" - ").trim() } : { q: m[1].trim() }); }
    }
    if (!out.length) for (const line of text.split(/\r?\n/)) if (line.trim() && !line.startsWith("#")) out.push({ q: line.split(/[\\/]/).pop().replace(/\.[a-z0-9]+$/i, "").replace(/^\d+[\s.-]+/, "").replace(/[_]/g, " ") });
    return { name, items: out };
  }
  // Spreadsheets: Exportify / TuneMyMusic / Soundiiz CSV, Apple Music's tab-separated .txt export
  const head = text.split(/\r?\n/)[0] || "";
  const delim = head.includes("\t") ? "\t" : head.split(";").length > head.split(",").length ? ";" : ",";
  const rows = csvRows(text, delim);
  if (rows.length > 1) {
    const h = rows[0].map((x) => x.trim().toLowerCase());
    const ti = h.findIndex((x) => /^(track name|name|title|song|track|song name|track title)$/.test(x));
    const ai = h.findIndex((x) => /^(artist name\(s\)|artist names?|artists?|artist\(s\)|album artist)$/.test(x));
    if (ti >= 0) return { name, items: rows.slice(1).map((r) => ({ title: (r[ti] || "").trim(), artist: ai >= 0 ? firstArtist(r[ai]) : "" })).filter((x) => x.title) };
  }
  // Spotify song links (what you get when you select songs in Spotify and copy them).
  const sp = spotifyIds(text);
  if (sp.length) return { name: name || "Spotify playlist", items: sp.map((id) => ({ sp: id })) };
  // Anything else: one song per line ("Song - Artist", "Artist - Song", or just a title).
  return { name, items: text.split(/\r?\n/).map((l) => l.replace(/^\s*\d+[.)]\s*/, "").trim()).filter((l) => l && l.length < 200).map((q) => ({ q })) };
}

/* Spotify: other websites can't read a playlist, but each song link can be looked up one at a time.
   Spotify's public embed info gives the title and cover art; the matching Deezer song is the one with
   the same title whose album cover looks the same (that's how we know the artist). */
const spotifyIds = (text) => [...new Set([...String(text).matchAll(/(?:open\.spotify\.com\/(?:intl-[a-z]+\/)?track\/|spotify:track:)([A-Za-z0-9]{22})/g)].map((m) => m[1]))];
const spInfoCache = new Map();
async function spotifyInfo(id) {
  if (spInfoCache.has(id)) return spInfoCache.get(id);
  const p = (async () => {
    for (let i = 0; i < 3; i++) {
      try {
        const r = await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/track/${id}`)}`);
        if (r.ok) { const j = await r.json(); return { title: j.title || "", cover: j.thumbnail_url || "" }; }
      } catch {}
      await sleep(800 * (i + 1));
    }
    return null;
  })();
  spInfoCache.set(id, p);
  return p;
}
async function coverPrint(url) {
  const img = new Image(); img.crossOrigin = "anonymous"; img.src = url;
  await img.decode();
  const c = document.createElement("canvas"); c.width = c.height = 16;
  const x = c.getContext("2d"); x.drawImage(img, 0, 0, 16, 16);
  const d = x.getImageData(0, 0, 16, 16).data, g = [];
  for (let i = 0; i < d.length; i += 4) g.push((d[i] + d[i + 1] + d[i + 2]) / 3);
  return g;
}
const coverDiff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };
const bareTitle = (t) => norm(String(t).replace(/\(.*?\)|\[.*?\]|\s-\s.*$/g, ""));
async function resolveSpotify(id) {
  const info = await spotifyInfo(id);
  if (!info?.title) return null;
  // Search by the plain title ("Dreams", not "Dreams - 2004 Remaster"); extra words throw the search off.
  const plain = String(info.title).replace(/\(.*?\)|\[.*?\]|\s-\s.*$/g, "").trim() || info.title;
  const want = bareTitle(info.title), wantExtra = /\(|\[|\s-\s/.test(info.title);
  let cands = [];
  for (const q of [...new Set([plain, info.title])]) {
    try { cands = ((await jsonp(`https://api.deezer.com/search/track?q=${encodeURIComponent(q)}&limit=25&output=jsonp`)).data || []).filter((t) => t.preview); } catch {}
    cands = cands.filter((t) => bareTitle(t.title) === want || norm(t.title) === norm(info.title));
    if (cands.length) break;
  }
  if (!cands.length) return null;
  let mine = null;
  try { if (info.cover) mine = await coverPrint(info.cover); } catch {}
  const scored = [];
  for (const t of cands.slice(0, 12)) {
    let d = 60;
    if (mine && t.album?.cover_small) { try { d = coverDiff(mine, await coverPrint(t.album.cover_small)); } catch {} }
    // Same cover is the strong signal; a remix/live/remaster tag Spotify's title doesn't have counts against it.
    const extra = !wantExtra && /\(|\[|\s-\s/.test(t.title) ? 35 : 0;
    scored.push({ t, score: d + extra });
  }
  scored.sort((a, b) => a.score - b.score);
  const best = scored[0];
  // No close cover match: trust it only if the closest cover and Deezer's most popular exact-title result
  // are the same artist (two separate signals agreeing), or the title is distinctive and unique.
  if (best.score > 55) {
    const agree = primaryArtist(cands[0].artist?.name || "") === primaryArtist(best.t.artist?.name || "");
    if (!agree && !(cands.length === 1 && want.length > 8)) return null;
  }
  return fromDeezer(best.t);
}

// Crate's helper on Cloudflare reads Spotify playlist links (browsers can't). Empty = not set up.
const SPOTIFY_HELPER = "https://crate-spotify.logankramer032007.workers.dev";
async function spotifyPlaylist(link) {
  if (!SPOTIFY_HELPER) return null;
  try {
    const r = await fetch(`${SPOTIFY_HELPER}/?url=${encodeURIComponent(link)}`);
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || "The Spotify helper didn't answer.");
    return j;
  } catch (e) {
    if (/music\.apple\.com/i.test(link)) throw new Error(`Couldn't open that Apple Music link: ${e.message}`);
    throw new Error(`Couldn't open that Spotify link (${e.message}) You can still copy the songs instead: ${SPOTIFY_HOWTO}`);
  }
}
const SPOTIFY_HOWTO = "That's a link to a whole Spotify playlist, which Spotify won't let other websites open. Copy its songs instead: in the Spotify desktop app (the website doesn't allow selecting all), open the playlist, click a song, press Ctrl+A (⌘A on a Mac), then right-click a selected song › Share › Copy Song Links, and paste them into \"Paste songs\" here.";
const spotifyListOnly = (text) => !spotifyIds(text).length && /open\.spotify\.com\/(?:intl-[a-z]+\/)?(?:user\/[^/\s]+\/)?(playlist|album|artist|collection)|spotify:(playlist|album|user)|(?:spotify\.link|spoti\.fi)\/\w+/i.test(text);
// Pull a real Spotify link out of whatever was pasted (Google result links wrap it, sometimes encoded twice).
function findSpotifyLink(text) {
  let t = String(text);
  for (let i = 0; i < 3; i++) { try { const d = decodeURIComponent(t); if (d === t) break; t = d; } catch { break; } }
  const m = t.match(/https?:\/\/(?:open\.spotify\.com\/[^\s&"'<>]+|(?:spotify\.link|spoti\.fi)\/\w+)|spotify:(?:playlist|album):[A-Za-z0-9]{22}/i);
  return m ? m[0] : null;
}
// Show right away how many Spotify songs a paste contains, so it's obvious whether copying worked.
function pasteInfo() {
  const el = $("plPasteInfo"); if (!el) return;
  const text = $("plPaste").value;
  const ids = spotifyIds(text);
  el.classList.remove("err");
  if (ids.length) el.textContent = `Found ${ids.length} Spotify song${ids.length === 1 ? "" : "s"}.${ids.length % 100 === 0 ? " If your playlist is longer, Spotify only selects 100 at a time: press Ctrl+A again in Spotify and copy once more." : ""}`;
  else if (spotifyListOnly(text)) { if (SPOTIFY_HELPER) el.textContent = "Spotify playlist link. Press Find to open it."; else { el.textContent = SPOTIFY_HOWTO; el.classList.add("err"); } }
  else { const n = text.split(/\r?\n/).filter((l) => l.trim()).length; el.textContent = n ? `${n} song${n === 1 ? "" : "s"} to look up.` : ""; }
}
/* finding each playlist song and listening to it */
async function resolveTrack(it) {
  if (it.sp) return resolveSpotify(it.sp);
  const known = it.title && it.artist ? [...songs.values()].find((s) => songKey(s) === songKey(it)) : null;
  if (known) return known;
  const tries = it.title && it.artist ? [`artist:"${it.artist}" track:"${it.title}"`, `${it.title} ${it.artist}`] : [it.q];
  for (const q of tries) {
    try {
      const r = await jsonp(`https://api.deezer.com/search/track?q=${encodeURIComponent(q)}&limit=5&output=jsonp`);
      const list = (r.data || []).filter((t) => t.preview);
      const hit = (it.title && list.find((t) => songKey(fromDeezer(t)) === songKey(it))) || list[0];
      if (hit) return fromDeezer(hit);
    } catch {}
  }
  try {
    const r = await jsonp(`https://itunes.apple.com/search?entity=song&limit=3&term=${encodeURIComponent(it.q || `${it.title} ${it.artist}`)}`);
    const a = (r.results || []).find((x) => x.previewUrl);
    if (a) return fromApple(a);
  } catch {}
  return null;
}
async function deezerPlaylist(url) {
  const id = (url.match(/playlist\/(\d+)/) || [])[1];
  if (!id) throw new Error("That doesn't look like a Deezer playlist link. It should look like deezer.com/playlist/1234567.");
  const info = await jsonp(`https://api.deezer.com/playlist/${id}?output=jsonp`);
  if (info.error) throw new Error("Deezer couldn't open that playlist. Make sure it's public.");
  const tracks = [];
  for (let index = 0; index < 400; index += 100) {
    const page = await jsonp(`https://api.deezer.com/playlist/${id}/tracks?limit=100&index=${index}&output=jsonp`);
    tracks.push(...(page.data || []));
    if (!page.next) break;
  }
  return { name: info.title || "Deezer playlist", tracks };
}

async function loadPlaylist(job) {
  let name = "Your playlist", items = [], direct = null, source = plTab;
  if (plTab === "link") {
    const url = checkPlaylistLink($("plLink").value);
    if (spotifyIds(url).length && !spotifyListOnly(url)) { ({ items } = parsePlaylist(url)); name = "Spotify songs"; }
    else if (spotifyListOnly(url) && SPOTIFY_HELPER) {
      plStatus("Opening the Spotify playlist…");
      const sp = await spotifyPlaylist(url);
      if (!sp.tracks.length) throw new Error("That Spotify playlist looks empty, or it's private. Make it public and try again.");
      name = sp.name; items = sp.tracks.map((t) => ({ title: t.title, artist: t.artist }));
    }
    else if (/spotify\.com|spotify:/i.test(url)) throw new Error(SPOTIFY_HOWTO);
    else if (/music\.apple\.com\/[^\s]*(playlist|album)\//i.test(url) && SPOTIFY_HELPER) {
      plStatus("Opening the Apple Music playlist…");
      const am = await spotifyPlaylist(url);
      if (!am.tracks.length) throw new Error("That Apple Music playlist looks empty, or it isn't shared publicly. In Apple Music: ⋯ › Share Playlist › Copy Link.");
      name = am.name; items = am.tracks.map((t) => ({ title: t.title, artist: t.artist }));
    }
    if (/youtube\.com|youtu\.be|soundcloud\.com/i.test(url)) throw new Error("That service doesn't let other websites read playlists. Convert it to a CSV file with tunemymusic.com, then use \"Upload a file\".");
    if (/deezer\.page\.link|link\.deezer\.com/i.test(url)) throw new Error("That's a Deezer share link. Open it, then copy the full address from your browser (deezer.com/…/playlist/…) and paste that.");
    if (!items.length && !/deezer\.com/i.test(url))
      throw new Error("That isn't a playlist link Crate can open. Paste a Spotify (open.spotify.com/playlist/…), Apple Music (music.apple.com/…/playlist/…) or Deezer (deezer.com/playlist/…) playlist link.");
    if (!items.length) {
      plStatus("Opening the Deezer playlist…");
      const d = await deezerPlaylist(url);
      name = d.name; direct = d.tracks.filter((t) => t.preview);
    }
  } else if (plTab === "file") {
    const f = $("plFile").files[0];
    if (!f) throw new Error("Choose a playlist file first.");
    const buf = await f.arrayBuffer();
    const b = new Uint8Array(buf);
    const text = b[0] === 0xff && b[1] === 0xfe ? new TextDecoder("utf-16le").decode(buf) : b[0] === 0xfe && b[1] === 0xff ? new TextDecoder("utf-16be").decode(buf) : new TextDecoder("utf-8").decode(buf);
    ({ name, items } = parsePlaylist(text, f.name));
    if (!items.length) throw new Error("Couldn't find any songs in that file. Try a CSV from exportify.app or tunemymusic.com.");
  } else {
    const text = $("plPaste").value.trim();
    if (!text) throw new Error("Paste some songs first, one per line.");
    if (spotifyListOnly(text)) {
      if (!SPOTIFY_HELPER) throw new Error(SPOTIFY_HOWTO);
      $("plLink").value = text.split(/\s+/).find((w) => /spotify/.test(w)) || text;
      document.querySelector('[data-pltab="link"]').click();
      return loadPlaylist(job);
    }
    ({ items } = parsePlaylist(text));
    name = items[0]?.sp ? "Spotify playlist" : "Pasted playlist";
  }
  const total = direct ? direct.length : items.length;
  const work = direct ? direct.map((t) => ({ track: t })) : items;
  const ids = [], missed = [], resolvedKeys = [];
  let n = 0;
  // Look songs up a few at a time; listening happens one at a time on your device.
  const lookups = work.map((it) => it.track ? Promise.resolve(fromDeezer(it.track)) : null);
  const lookup = (i) => (lookups[i] ||= resolveTrack(work[i]));
  for (let i = 0; i < work.length; i++) {
    check(job);
    for (let k = i; k < Math.min(work.length, i + 4); k++) lookup(k);
    const c = await lookup(i);
    check(job);
    n++;
    const label = work[i].track ? `${work[i].track.title} by ${work[i].track.artist?.name}` : work[i].sp ? `"${(await spotifyInfo(work[i].sp))?.title || "a Spotify song"}"` : work[i].title ? `${work[i].title} by ${work[i].artist || "?"}` : work[i].q;
    if (c && work[i].sp) resolvedKeys.push(songKey(c));
    if (!c) { missed.push(label); continue; }
    plStatus(`Listening to your playlist: ${c.title} by ${c.artist} (${n} of ${work.length})…`);
    try {
      const existing = songs.get(c.id) || [...songs.values()].find((s) => songKey(s) === songKey(c));
      if (existing) {
        if (existing.discovered) await saveSong({ ...existing, discovered: false });
        if (!ids.includes(existing.id)) ids.push(existing.id);
        continue;
      }
      const res = await fetch(c.previewUrl);
      check(job);
      if (!res.ok) { missed.push(label); continue; }
      const emb = await embedAudio(await res.arrayBuffer());
      check(job);
      await saveSong({ ...c, emb, discovered: false, playlist: name });
      ids.push(c.id);
    } catch (e) { if (isCancel(e)) throw e; missed.push(label); }
  }
  updateStat();
  if (ids.length < 3) throw new Error(`Only found ${ids.length} of the songs, which isn't enough to learn the playlist's vibe.`);
  const allKeys = direct ? direct.map((t) => songKey(fromDeezer(t))) : items.filter((it) => it.title).map((it) => songKey({ title: it.title, artist: it.artist || "" }));
  const allQs = direct ? [] : items.filter((it) => it.q).map((it) => norm(it.q));
  allKeys.push(...resolvedKeys);
  // Spotify songs Crate didn't sample: grab their titles so they're never suggested back to you.
  const spRest = items.filter((it) => it.sp && !work.includes(it));
  for (let i = 0; i < spRest.length; i += 6) {
    check(job);
    plStatus(`Noting the rest of the playlist's songs (${Math.min(i + 6, spRest.length)} of ${spRest.length})…`);
    const infos = await Promise.all(spRest.slice(i, i + 6).map((it) => spotifyInfo(it.sp)));
    for (const inf of infos) if (inf?.title) allQs.push(norm(inf.title));
  }
  playlist = { name, ids, missed, total, source, key: plInputKey(), allKeys, allQs };
  savePlaylist();
  return playlist;
}
const plInputKey = () => plTab === "link" ? "link:" + $("plLink").value.trim() : plTab === "file" ? "file:" + ($("plFile").files[0]?.name || "") + ($("plFile").files[0]?.size || "") : "paste:" + $("plPaste").value.trim().length + ":" + $("plPaste").value.trim().slice(0, 80);

/* what the playlist sounds like */
async function describePlaylist(pl, job) {
  const list = pl.ids.map((id) => songs.get(id)).filter(Boolean);
  const vecs = await getTraitVecs();
  check(job);
  const stats = traitStats(vecs);
  const profs = list.map((s) => profileOf(s.emb, vecs, stats));
  const profile = profs[0].map((_, i) => profs.reduce((a, p) => a + p[i], 0) / profs.length);
  // The artists that show up most, and their genre tags from MusicBrainz, weighted by how often they appear.
  const counts = new Map();
  for (const s of list) { const a = s.artist.split(/,|&| feat\.?| ft\.?| x | with /i)[0].trim(); counts.set(a, (counts.get(a) || 0) + 1); }
  const topArtists = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const tagW = new Map();
  let k = 0;
  for (const [a, c] of topArtists.slice(0, 6)) {
    check(job);
    k++;
    plStatus(`Reading the playlist's genres (${k} of ${Math.min(6, topArtists.length)})…`);
    const info = await mbArtist(a);
    for (const [t, x] of info.tags) tagW.set(t, (tagW.get(t) || 0) + x * c);
  }
  const mx = Math.max(1, ...tagW.values());
  const tags = [...tagW.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([t, x]) => [t, Math.round((x / mx) * 100) / 100]);
  return { profile, tags, list, topArtists };
}
function renderPlaylistSummary(pl, d) {
  const box = $("plSummary");
  box.textContent = ""; box.classList.remove("hidden");
  const h = document.createElement("h3"); h.textContent = `${pl.name}: what Crate hears`; box.append(h);
  const p = d.profile;
  const genres = nameTags(d.tags, 5);
  const mood = strongest(p, "mood", 3), vox = strongest(p, "vocals", 2), inst = strongest(p, "instruments", 3), prod = strongest(p, "production", 2), set = strongest(p, "setting", 2), energy = strongest(p, "energy", 1);
  const lines = [
    ["Songs", pl.missed.length ? `Listened to ${pl.ids.length} of the ${pl.ids.length + pl.missed.length} songs; couldn't find ${pl.missed.length} on Apple Music or Deezer.` : `Listened to all ${pl.ids.length} song${pl.ids.length === 1 ? "" : "s"}.`],
    ["Most played artists", listWords(d.topArtists.slice(0, 5).map(([a, c]) => (c > 1 ? `${a} (${c})` : a)))],
    ["Style", genres.length ? `${cap(listWords(genres))} (genre tags from MusicBrainz listeners).` : "Genre tags weren't available for these artists."],
    ["Mood", `${cap(listWords(mood.map((x) => x.w)))}, with ${energy[0].w} energy overall.`],
    ["Sound", `${cap(listWords(vox.map((x) => x.w)))} over ${listWords(inst.map((x) => x.w))}. Production leans ${listWords(prod.map((x) => x.w))}.`],
  ];
  const dl = document.createElement("dl");
  for (const [k, v] of lines) { const dt = document.createElement("dt"); dt.textContent = k; const dd = document.createElement("dd"); dd.textContent = v; dl.append(dt, dd); }
  box.append(dl);
  if (pl.missed.length) {
    const det = document.createElement("details");
    const sm = document.createElement("summary"); sm.textContent = `Songs Crate couldn't find (${pl.missed.length})`;
    const ul = document.createElement("p"); ul.className = "hint"; ul.textContent = pl.missed.slice(0, 60).join(" · ");
    det.append(sm, ul); box.append(det);
  }
}

/* finding songs for it */
function playlistSongs(state) {
  const out = [];
  for (const g of state.groups) if (g.songs[0]) out.push({ ...g.songs[0], g });
  for (const g of state.groups) { if (out.length >= PL_SHOW) break; if (g.songs[1]) out.push({ ...g.songs[1], g }); }
  return out.slice(0, PL_SHOW).sort((a, b) => b.score - a.score);
}
function plRow(x, i, state, onPlaylist) {
  const li = document.createElement("li"); li.className = "plrow";
  const num = document.createElement("span"); num.className = "snum"; num.textContent = i + 1;
  const art = document.createElement(x.s.artwork ? "img" : "div"); art.className = "art sm";
  if (x.s.artwork) { art.src = x.s.artwork; art.alt = ""; art.loading = "lazy"; } else art.textContent = "♪";
  const txt = document.createElement("div"); txt.className = "stxt";
  const t = document.createElement("div"); t.className = "t"; t.textContent = x.s.title;
  const a = document.createElement("div"); a.className = "a";
  const key = primaryArtist(x.s.artist);
  const size = fans[key] >= 0 ? ` · ${fanText(fans[key])}` : "";
  a.textContent = `${x.s.artist}${onPlaylist ? " · artist on your playlist" : x.g?.isNew ? " · new to you" : ""}${size}`;
  // Which playlist songs it sits closest to (for the same artist, prefer songs by someone else so it says something new).
  const near = state.targets.map((e, k) => ({ k, d: dot(e, x.s.emb) })).sort((p, q) => q.d - p.d).map((n) => songs.get(state.ids[n.k])).filter(Boolean);
  const near2 = (onPlaylist ? near.filter((s) => primaryArtist(s.artist) !== key) : near).slice(0, 2);
  const why = document.createElement("div"); why.className = "why";
  if (onPlaylist) why.textContent = `Fits next to ${listWords(near2.map((s) => `"${s.title}" by ${s.artist.split(/,|&| feat/i)[0].trim()}`))}.`;
  else {
    const theirs = new Set((mbCache[x.g.key]?.tags || []).map(([tg]) => tg));
    const shared = nameTags((state.desc?.tags || []).filter(([tg]) => theirs.has(tg)), 2);
    why.textContent = `Fits next to ${listWords(near2.map((s) => `"${s.title}"`))}${x.g.producer ? ` · same producer as your playlist (${x.g.producer})` : ""}${shared.length ? ` · also tagged ${listWords(shared)}` : ""}${x.g.genre != null && x.g.genre < 0.1 && !shared.length ? " · different style, similar sound" : ""}.`;
  }
  txt.append(t, a, why, linkRow(searchLinks(x.s), "links small"));
  li.append(num, art, txt);
  if (x.s.previewUrl) {
    const b = document.createElement("button"); b.className = "play"; b.textContent = "▶"; b.setAttribute("aria-label", `Play ${x.s.title}`);
    b._song = x.s; b.dataset.song = x.s.id;
    b.addEventListener("click", () => togglePlay(x.s, b));
    li.append(b);
  }
  return li;
}
function renderPlaylistResults(state) {
  const ol = $("plList"); ol.textContent = "";
  const sec = $("plResults"); sec.dataset.filled = "1"; sec.classList.remove("hidden");
  const items = playlistSongs(state);
  state.shownSongs = items;
  items.forEach((x, i) => ol.append(plRow(x, i, state, false)));
  const same = state.same || [];
  $("plSameBox").classList.toggle("hidden", !same.length);
  const ol2 = $("plSame"); ol2.textContent = "";
  same.forEach((x, i) => ol2.append(plRow(x, i, state, true)));
  setTimeout(() => { renderFeedback("playlist"); paintButtons(); }, 0);
}
// Songs by artists already on the playlist that it doesn't have yet, kept only if they fit its vibe.
async function sameArtistPicks(state, job) {
  const pl = playlist || {};
  const inPl = new Set([...(pl.allKeys || []), ...state.d.list.map((s) => songKey(s))]);
  const inPlQ = new Set(pl.allQs || []);
  const onPlaylist = (s) => inPl.has(songKey(s)) || inPlQ.has(norm(`${s.title} - ${s.artist}`)) || inPlQ.has(norm(`${s.artist} - ${s.title}`)) || inPlQ.has(norm(s.title));
  const artists = state.d.topArtists.slice(0, 6).map(([a]) => a);
  const keys = new Set(state.d.list.map((s) => primaryArtist(s.artist)));
  let k = 0;
  for (const name of artists) {
    check(job);
    k++;
    status(`Listening to more by artists on your playlist: ${name} (${k} of ${artists.length})…`);
    let list = [];
    try { list = await findArtistSongs(name, 6); } catch {}
    for (const r of list) {
      check(job);
      if (songs.has(r.id) || onPlaylist(r) || [...songs.values()].some((s) => songKey(s) === songKey(r))) continue;
      try {
        const res = await fetch(r.previewUrl);
        if (!res.ok) continue;
        const emb = await embedAudio(await res.arrayBuffer());
        check(job);
        await saveSong({ ...r, discovered: false, emb });
      } catch (e) { if (isCancel(e)) throw e; }
    }
  }
  updateStat();
  const seen = new Set();
  const pool = [...songs.values()].filter((s) => keys.has(primaryArtist(s.artist)) && !state.exclude.has(s.id) && !onPlaylist(s))
    .filter((s) => { const kk = songKey(s); if (seen.has(kk)) return false; seen.add(kk); return true; })
    .map((s) => ({ s, ...state.scorer(s) }))
    .map((x) => ({ ...x, z: (x.score - state.scorer.mean) / state.scorer.scale }))
    .filter((x) => x.z > 0.3)
    .sort((a, b) => b.score - a.score);
  const per = new Map(), out = [];
  for (const x of pool) {
    const a = primaryArtist(x.s.artist);
    if ((per.get(a) || 0) >= 2) continue;
    per.set(a, (per.get(a) || 0) + 1);
    out.push(x);
    if (out.length >= 8) break;
  }
  state.same = out;
}
async function findForPlaylist(state, job) {
  const lvl = state.lvl;
  const top = state.d.topArtists.slice(0, 4).map(([a]) => a);
  // Producers: one song from each of the playlist's main artists.
  const prodSeeds = state.d.topArtists.slice(0, 5).map(([a]) => state.d.list.find((s) => s.artist.split(/,|&| feat\.?| ft\.?| x | with /i)[0].trim() === a)).filter(Boolean);
  const pr = await discoverByProducers(prodSeeds, job, lvl);
  check(job);
  await discoverFrom(top, job, lvl, 6, 1);
  check(job);
  await discoverByDescription(state.d.profile, job, lvl, state.d.tags, null);
  check(job);
  const vecs = await getTraitVecs();
  const g = nameTags(state.d.tags, 3);
  const sentence = [g.join(", "), ...descWeights(state.d.profile, g.length > 0).filter((x) => x.z > 0).slice(0, 5).map((x) => ALL_TRAITS[x.i].p)].filter(Boolean).join(", ");
  let textEmb = null;
  try { plStatus("Matching songs against the playlist's description…"); textEmb = await ask("text", { text: sentence }); } catch (e) { if (isCancel(e)) throw e; }
  check(job);
  traitStatsCache = null;
  state.desc = { vecs, stats: traitStats(vecs), weights: descWeights(state.d.profile, state.d.tags.length > 0), textEmb, tags: state.d.tags, year: null, many: true, producers: pr.links };
  const pick = () => pickArtists(state.target, state.exclude, state.seedKeys, lvl, state.desc, state.skip, PL_SHOW, state.targets);
  let r = await pick();
  check(job);
  if (r.groups.length) {
    const added = await snowball(r.groups, job, lvl);
    check(job);
    if (added) { traitStatsCache = null; state.desc.stats = traitStats(vecs); r = await pick(); }
  }
  Object.assign(state, { groups: r.groups, scorer: r.scorer });
  noteShown(r.groups);
}

async function runPlaylist(more) {
  if (plBusy) return;
  if (finding) return plStatus("A song search is running above. Wait for it to finish (or cancel it) first.", true);
  const job = (plJob = { cancelled: false });
  plBusy = true; statusTarget = "plStatus";
  startProgress("plStatus", more ? "newlist" : "playlist");
  plStatus(more ? "Finding 20 different songs…" : "Getting started…");
  $("plCancel").classList.remove("hidden"); $("plFind").disabled = true; $("plMore").disabled = true;
  try {
    if (!more && plTab === "link" && !(playlist && playlist.key === plInputKey())) checkPlaylistLink($("plLink").value);
    await warmUp();
    if (more) {
      const st = plState;
      st.groups.forEach((g) => st.skip.add(g.key));
      const r = await pickArtists(st.target, st.exclude, st.seedKeys, st.lvl, st.desc, st.skip, PL_SHOW, st.targets);
      if (!r.groups.length) throw new Error("You've seen every artist Crate has found for this playlist. Press Find again to go looking for more.");
      Object.assign(st, { groups: r.groups, scorer: r.scorer });
      noteShown(r.groups);
    } else {
      // Reuse a playlist Crate already listened to, but only if it heard all of it (older versions stopped at 50 songs).
      let pl = playlist && playlist.key === plInputKey() && playlist.ids.every((id) => songs.has(id)) && playlist.ids.length + (playlist.missed?.length || 0) >= (playlist.total || 0) ? playlist : null;
      if (!pl) pl = await loadPlaylist(job);
      check(job);
      const d = await describePlaylist(pl, job);
      check(job);
      renderPlaylistSummary(pl, d);
      const targets = d.list.map((s) => s.emb);
      plState = {
        d, ids: d.list.map((s) => s.id), targets, target: average(targets), lvl: levelNow(),
        exclude: new Set(d.list.map((s) => s.id)), seedKeys: new Set(d.list.map((s) => primaryArtist(s.artist))), skip: new Set(),
        render: renderPlaylistResults,
      };
      await findForPlaylist(plState, job);
    }
    check(job);
    renderPlaylistResults(plState);
    job.shown = true;
    if (!more) { await sameArtistPicks(plState, job); renderPlaylistResults(plState); }
    await deepen(plState, job, 4);
    renderPlaylistResults(plState);
    const nSame = (plState.same || []).length;
    plStatus(`${plState.shownSongs.length} songs that would fit on "${playlist.name}" from artists who aren't on it yet${plState.lvl.max !== Infinity ? ` (${plState.lvl.label.toLowerCase()})` : ""}${nSame ? `, plus ${nSame} more from artists already on it` : ""}.`);
  } catch (e) {
    if (isCancel(e) || job.cancelled) plStatus(job.shown ? "Stopped. Showing what Crate found so far." : "Cancelled.");
    else plStatus(e.message, true);
  } finally {
    if (plJob === job) { plBusy = false; statusTarget = "findStatus"; $("plCancel").classList.add("hidden"); $("plFind").disabled = false; $("plMore").disabled = false; endProgress(job.shown && !job.cancelled); }
  }
}
$("plFind").addEventListener("click", () => runPlaylist(false));
$("plMore").addEventListener("click", () => { if (plState?.groups) runPlaylist(true); });
$("plCancel").addEventListener("click", () => { if (!plBusy || !plJob) return; plJob.cancelled = true; resetAudioWorker(); plStatus("Cancelling…"); });
$("plCopy").addEventListener("click", async () => {
  const items = [...(plState?.shownSongs || []), ...(plState?.same || [])];
  const text = items.map((x) => `${x.s.title} - ${x.s.artist}`).join("\n");
  try { await navigator.clipboard.writeText(text); $("plCopy").textContent = "Copied!"; }
  catch { const ta = document.createElement("textarea"); ta.value = text; document.body.append(ta); ta.select(); document.execCommand("copy"); ta.remove(); $("plCopy").textContent = "Copied!"; }
  setTimeout(() => ($("plCopy").textContent = "Copy list"), 1800);
});
if (playlist?.name) plStatus(`Last playlist: "${playlist.name}" (${playlist.ids.length} songs). Load it again or bring in a new one.`);
try { const v = localStorage.getItem("crate.view"); if (v === "playlist") document.querySelector('[data-view="playlist"]').click(); } catch {}


/* ---------- feedback: tell Crate what was off, tick what you liked, then get a new list or more of the same ---------- */
const FB = {
  search: { box: "fbS", text: "fbTextS", checks: "fbChecksS", status: "findStatus" },
  playlist: { box: "fbP", text: "fbTextP", checks: "fbChecksP", status: "plStatus" },
};
// The songs a list showed, for the "songs you liked" checklist.
function shownSongsFor(kind) {
  if (kind === "search") {
    const st = lastSearch?.state;
    return st ? st.groups.flatMap((g) => g.songs.map((x) => ({ s: x.s, key: g.key, name: g.name }))) : [];
  }
  if (!plState) return [];
  return [...(plState.shownSongs || []), ...(plState.same || [])].map((x) => ({ s: x.s, key: primaryArtist(x.s.artist), name: x.s.artist }));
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
    const cb = document.createElement("input"); cb.type = "checkbox"; cb.id = id; cb.value = x.s.id; cb.checked = was.has(x.s.id);
    const t = document.createElement("span"); t.textContent = `${x.s.title} — ${x.s.artist}`;
    row.append(cb, t); list.append(row);
  });
}
document.querySelectorAll("[data-fbskip]").forEach((b) => b.addEventListener("click", () => {
  const f = FB[b.dataset.fbskip];
  $(f.text).value = "";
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
const NEG = /\b(too|no|not|less|fewer|don'?t|didn'?t|hate|hated|without|stop|annoying|boring|overplayed|cheesy)\b/;
const POS = /\b(not enough|needs? more|need more|wanted more|want more|more|lacked|lacking|missing|wish|should have|needed)\b/;
async function readFeedback(text, shown) {
  const out = { adj: [], fanMax: undefined, ban: new Set(), notes: [], unused: [] };
  const clauses = String(text || "").toLowerCase().split(/[.,;!?\n]+|\band\b|\bbut\b|\balso\b/).map((c) => c.trim()).filter((c) => c.length > 1);
  if (!clauses.length) return out;
  const fanVals = shown.map((x) => fans[x.key]).filter((n) => n >= 0).sort((a, b) => a - b);
  const median = fanVals.length ? fanVals[Math.floor(fanVals.length / 2)] : null;
  const vecs = await getTraitVecs();
  for (const c of clauses) {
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
    const named = [...new Map(shown.map((x) => [x.key, x])).values()].filter((x) => x.key.length > 2 && norm(c).includes(x.key));
    if (named.length) { named.forEach((x) => { out.ban.add(x.key); out.notes.push(`no more ${x.name}`); }); continue; }
    // Sound traits: match the note's words to the traits Crate can hear (plain words first; they're reliable).
    const want = POS.test(c) && !/\btoo\b/.test(c);
    const sign = want ? 1 : -1; // it answers "what was wrong", so a bare phrase means less of it
    let idx = traitsForWords(c);
    if (!idx.length) {
      // Unusual wording: fall back to the listening AI, but only when it's very sure.
      const phrase = c.replace(/\b(too|much|many|not enough|enough|needs?|wanted|want|more|less|fewer|no|not|don'?t|didn'?t|the|songs?|a lot of|lots? of|very|so|really|kind of|kinda|i|it|was|were|is|are)\b/g, " ").replace(/\s+/g, " ").trim();
      if (phrase.length > 2) {
        try {
          const emb = await ask("text", { text: phrase });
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
  if (!st || !st.groups || fbBusy) return;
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
    await warmUp();
    const shown = shownSongsFor(kind);
    const checked = new Set([...$(f.box).querySelectorAll("input[type=checkbox]:checked")].map((c) => c.value));
    const liked = shown.filter((x) => checked.has(x.s.id));
    const disliked = liked.length ? shown.filter((x) => !checked.has(x.s.id)) : [];
    say("Reading your notes…");
    const fb = await readFeedback($(f.text).value, shown);
    check(job);
    // Artist size from the notes: move the underground setting so it's visible and sticks.
    if (fb.fanMax !== undefined) {
      underMax = fb.fanMax;
      try { localStorage.setItem("crate.underMax", Number.isFinite(underMax) ? String(underMax) : "any"); } catch {}
      for (const id of ["under", "under2"]) if ($(id)) { $(id).value = String(fansToSlider(underMax)); $(id).dispatchEvent(new Event("input")); }
      underMax = fb.fanMax;
    }
    const lvl = levelNow();
    st.lvl = lvl;
    // Never repeat what was just shown, or an artist the notes ruled out.
    st.skip = st.skip || new Set();
    shown.forEach((x) => st.skip.add(x.key));
    fb.ban.forEach((k) => st.skip.add(k));
    const vecs = await getTraitVecs();
    traitStatsCache = null;
    const base = st.desc || { vecs, weights: [], tags: [], year: null };
    const desc = { ...base, vecs, stats: traitStats(vecs), weights: applyAdj(base.weights || [], fb.adj), avoid: disliked.map((x) => x.s.emb) };
    st.desc = desc;
    // Where to aim.
    const likedEmb = liked.map((x) => x.s.emb);
    let target = st.target;
    const mix = (a, b, wa) => { const v = a.map((x, i) => wa * x + (1 - wa) * b[i]); const n = Math.hypot(...v) || 1; return v.map((x) => x / n); };
    // Each new list keeps going the way the last one was heading. Ticked songs pull it hard toward what you
    // like (and that pull carries into the next list too); with nothing ticked it leans toward the list's best matches.
    let dirArtists = [];
    if (likedEmb.length) {
      target = mix(st.target, average(likedEmb), 0.45);
      st.liked = [...(st.liked || []), ...likedEmb].slice(-24);
      dirArtists = [...new Map(liked.map((x) => [x.key, x.name])).values()].slice(0, 4);
    } else {
      const lead = shown.slice(0, Math.min(6, shown.length));
      target = mix(st.target, average(lead.map((x) => x.s.emb)), 0.75);
      dirArtists = [...new Map(lead.map((x) => [x.key, x.name])).values()].slice(0, 2);
    }
    st.target = target;
    if (dirArtists.length) { await discoverFrom(dirArtists, job, lvl, 6, 1); check(job); traitStatsCache = null; desc.stats = traitStats(vecs); }
    const n = kind === "search" ? ARTISTS : PL_SHOW;
    const allLiked = st.liked || [];
    const targets = kind === "playlist" ? [...st.targets, ...allLiked] : allLiked.length ? [target, ...allLiked] : null;
    const r = await pickArtists(target, st.exclude, st.seedKeys, lvl, desc, st.skip, n, targets);
    check(job);
    if (!r.groups.length) throw new Error("Crate has run out of new artists for this. Try a new search, or loosen the underground setting.");
    st.groups = r.groups; st.scorer = r.scorer;
    noteShown(r.groups);
    if (kind === "search") renderResults(st); else { st.same = []; renderPlaylistResults(st); }
    $(f.text).value = "";
    renderFeedback(kind);
    job.shown = true;
    await deepen(st, job, kind === "search" ? SONGS_TO_HEAR : 4);
    if (kind === "playlist") renderPlaylistResults(st);
    renderFeedback(kind);
    const what = [
      ...fb.notes,
      liked.length ? `closer to the ${liked.length} song${liked.length === 1 ? "" : "s"} you liked` : "",
      disliked.length && liked.length ? "away from the ones you didn't tick" : "",
    ].filter(Boolean);
    endProgress(true);
    say(`A new list: ${r.groups.length} artists you haven't been shown yet${what.length ? `, steered toward ${listWords(what)}` : ""}.${fb.unused.length ? ` Crate couldn't turn "${fb.unused.join('", "')}" into a sound to change. Try words like slower, less rap, more guitar, or too mainstream.` : ""}`);
  } catch (e) {
    if (isCancel(e) || job.cancelled) say(job.shown ? "Stopped. Showing what Crate found so far." : "Cancelled.");
    else say(e.message, true);
  } finally {
    fbBusy = false; statusTarget = "findStatus"; endProgress(false);
    if (kind === "search") { if (findJob === job) { finding = false; $("cancelFind").classList.add("hidden"); } }
    else if (plJob === job) { plBusy = false; $("plCancel").classList.add("hidden"); }
    $(f.box).querySelectorAll("button").forEach((b) => (b.disabled = false));
  }
}
document.querySelectorAll("[data-fbgo]").forEach((b) => b.addEventListener("click", () => runFeedback(b.dataset.kind)));


/* ---------- start ---------- */
(async () => {
  dbh = await openDB();
  await loadAll();
  if (!songs.size) {
    // A library.json placed next to the page gives every visitor a ready-made library.
    try {
      const res = await fetch("library.json", { cache: "no-cache" });
      if (res.ok) await importData(await res.json());
    } catch {}
  }
  updateStat();
  setTimeout(warmUp, 500);
})();
