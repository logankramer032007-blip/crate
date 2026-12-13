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
  worker = new Worker("worker.js?v=13", { type: "module" });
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
function chooseSuggestion(c) {
  $("suggest").classList.add("hidden");
  pendingChoice = c;
  $("libSearch").value = `${c.title} — ${c.artist}`;
  $("find").click();
}
let pendingChoice = null;

// Turn a chosen or best-matching song into the pick: listen to it if it's new, then select it.
async function useSong(c, job) {
  const existing = songs.get(c.id) || [...songs.values()].find((s) => songKey(s) === songKey(c));
  let id = existing?.id;
  if (!id) {
    status(`Listening to "${c.title}" by ${c.artist}…`);
    const res = await fetch(c.previewUrl);
    check(job);
    if (!res.ok) throw new Error("The preview for that song isn't available. Try another version of it.");
    const emb = await embedAudio(await res.arrayBuffer());
    check(job);
    await saveSong({ ...c, emb });
    updateStat();
    id = c.id;
  }
  check(job);
  picked = [id];
  renderPicked();
  $("libSearch").value = "";
  $("suggest").classList.add("hidden");
  status(`Picked "${c.title}" by ${c.artist}. Searching…`);
  return id;
}
async function addFromSearch(query, job) {
  status(`Looking up "${query}" on Apple Music and Deezer…`);
  const results = await searchSongs(query, 1);
  check(job);
  if (!results.length) throw new Error(`Couldn't find "${query}" on Apple Music or Deezer. Check the spelling, or pick from the list as you type.`);
  return useSong(results[0], job);
}
function renderPicked() {
  const box = $("picked");
  box.textContent = "";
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
}
function setSeedFile(f) { if (f) { seedFile = f; $("fileName").textContent = f.name; } }
$("seedFile").addEventListener("change", (e) => setSeedFile(e.target.files[0]));
const drop = $("fileDrop");
drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); setSeedFile(e.dataTransfer.files[0]); });

/* ---------- results: 3 from artists you know, 7 new, max 2 songs per artist ---------- */
const TOTAL = 10, PER_ARTIST = 2;
function myArtists() {
  return new Set([...songs.values()].filter((s) => !s.discovered).map((s) => norm(s.artist)));
}
function pickResults(target, exclude) {
  // All new artists if possible; only top up with artists you know when there aren't enough new ones yet.
  const mine = myArtists();
  const scored = [...songs.values()].filter((s) => !exclude.has(s.id))
    .map((s) => ({ s, score: dot(target, s.emb), isNew: !mine.has(norm(s.artist)) }))
    .sort((a, b) => b.score - a.score);
  const perArtist = new Map(), out = [];
  const take = (onlyNew) => {
    for (const x of scored) {
      if (out.length >= TOTAL) return;
      if (onlyNew !== x.isNew || out.includes(x)) continue;
      const a = norm(x.s.artist);
      if ((perArtist.get(a) || 0) >= PER_ARTIST) continue;
      out.push(x);
      perArtist.set(a, (perArtist.get(a) || 0) + 1);
    }
  };
  take(true);
  take(false);
  return out.sort((a, b) => b.score - a.score);
}

/* ---------- discovering new artists (Deezer's free related-artists data, Apple previews) ---------- */
const DISCOVER_ARTISTS = 10, SONGS_PER_NEW = 2;
async function discoverFrom(seedArtists, job) {
  const mine = myArtists();
  for (const artist of seedArtists.slice(0, 3)) {
    const key = "crate.disc." + norm(artist);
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
      related = (rel.data || []).map((a) => a.name).filter((n) => !mine.has(norm(n)));
      check(job);
    } catch (e) { if (isCancel(e)) throw e; continue; } // discovery is a bonus; never block the search on it
    const have = new Set([...songs.values()].map((s) => norm(s.artist)));
    const todo = related.filter((n) => !have.has(norm(n))).slice(0, DISCOVER_ARTISTS);
    let k = 0;
    for (const name of todo) {
      check(job);
      k++;
      status(`Discovering new artists like ${artist}: listening to ${name} (${k} of ${todo.length})…`);
      try {
        const list = await findArtistSongs(name, SONGS_PER_NEW);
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

/* ---------- searching ---------- */
const status = (m, err) => { $("findStatus").textContent = m; $("findStatus").classList.toggle("err", !!err); };
let finding = false, findJob = null, findRun = null;
$("find").addEventListener("click", async () => {
  // A new search while one is running replaces it: stop the old one first.
  if (finding && findJob) {
    findJob.cancelled = true;
    resetAudioWorker();
    try { await findRun; } catch {}
  }
  let done;
  findRun = new Promise((r) => (done = r));
  let target, exclude = new Set();
  const job = (findJob = { cancelled: false });
  finding = true; $("cancelFind").classList.remove("hidden");
  try {
    if (tab === "lib") {
      // Text still in the search box means the person wants that song: use it, not an older pick.
      const typed = $("libSearch").value.trim();
      const choice = pendingChoice; pendingChoice = null;
      if (choice) { await useSong(choice, job); check(job); }
      else if (typed) {
        const q = norm(typed);
        const hit = [...songs.values()].find((s) => norm(`${s.title} ${s.artist}`) === q || norm(s.title) === q);
        if (hit) { picked = [hit.id]; renderPicked(); $("libSearch").value = ""; $("suggest").classList.add("hidden"); }
        else await addFromSearch(typed, job);
        check(job);
      }
      if (!picked.length) throw new Error("Type a song (and artist) to search from.");
      if (songs.size < 2) throw new Error("Add some artists to your library below so there are songs to compare with.");
      target = average(picked.map((id) => songs.get(id).emb));
      picked.forEach((id) => exclude.add(id));
      await discoverFrom([...new Set(picked.map((id) => songs.get(id).artist))], job);
    } else if (!songs.size) {
      throw new Error("Your library is empty. Add some artists below first.");
    } else if (tab === "file") {
      if (!seedFile) throw new Error("Choose a song file first.");
      status("Listening to your file…");
      target = await embedAudio(await seedFile.arrayBuffer());
      check(job);
    } else {
      const text = $("desc").value.trim();
      if (!text) throw new Error("Describe the sound you're after.");
      status("Reading your description…");
      target = await ask("text", { text });
      check(job);
    }
    const ranked = pickResults(target, exclude);
    lastSearch = { target, ranked, mode: tab, seedLabel: tab === "lib" ? picked.map((id) => `"${songs.get(id).title}" by ${songs.get(id).artist}`).join(", ") : tab === "file" ? `the file "${seedFile.name}"` : `the description "${$("desc").value.trim()}"` };
    renderResults(ranked, tab === "text");
    const nNew = ranked.filter((x) => x.isNew).length, nKnown = ranked.length - nNew;
    status(!ranked.length ? "No other songs to compare yet. Add more artists below." :
      nKnown === 0 ? `${nNew} songs, all from artists new to you.` :
      `${nNew} from new artists, plus ${nKnown} from artists you know because Crate hasn't found enough new ones yet. Searching from more songs grows the pool.`, !ranked.length);
  } catch (e) {
    if (findJob !== job) return; // replaced by a newer search; let that one report
    if (isCancel(e) || job.cancelled) status("Search cancelled. Type a different song whenever you're ready.");
    else status(e.message, true);
  } finally {
    if (findJob === job) { finding = false; $("cancelFind").classList.add("hidden"); }
    done();
  }
});
$("cancelFind").addEventListener("click", () => {
  if (!finding || !findJob) return;
  findJob.cancelled = true;
  resetAudioWorker();
  status("Cancelling…");
});

let audioEl = null, playingBtn = null, lastSearch = null;
function renderResults(list, isText) {
  const ol = $("resultList");
  ol.textContent = "";
  $("explainSummary").textContent = "";
  $("explainSummary").classList.add("hidden");
  $("explainStatus").textContent = "";
  $("results").classList.toggle("hidden", !list.length);
  const scores = list.map((x) => x.score);
  const hi = Math.max(...scores), lo = Math.min(...scores);
  for (const { s, score } of list) {
    const li = document.createElement("li"); li.className = "song";
    let art;
    if (s.artwork) { art = document.createElement("img"); art.src = s.artwork; art.alt = ""; art.loading = "lazy"; }
    else { art = document.createElement("div"); art.textContent = "♪"; }
    art.className = "art";
    const info = document.createElement("div"); info.className = "info";
    const t = document.createElement("div"); t.className = "t"; t.textContent = s.title;
    const a = document.createElement("div"); a.className = "a"; a.textContent = s.artist + (s.album ? ` · ${s.album}` : "");
    const m = document.createElement("div"); m.className = "match";
    // Show a relative closeness label rather than raw numbers, which mean little to people.
    const rel = hi === lo ? 1 : (score - lo) / (hi - lo);
    const close = isText ? (rel > 0.66 ? "Strong match" : rel > 0.33 ? "Good match" : "Loose match") : (rel > 0.66 ? "Sounds very close" : rel > 0.33 ? "Sounds close" : "Same neighborhood");
    m.textContent = `${list.find((x) => x.s === s)?.isNew ? "New artist for you" : "An artist you listen to"} · ${close}`;
    const links = document.createElement("div"); links.className = "links";
    const L = searchLinks(s);
    [["apple", "Apple Music"], ["spotify", "Spotify"], ["soundcloud", "SoundCloud"], ["youtube", "YouTube Music"]].forEach(([k, label], i) => {
      const el = document.createElement("a"); el.href = L[k]; el.target = "_blank"; el.rel = "noopener"; el.textContent = label;
      if (i === 0) el.className = "first";
      links.append(el);
    });
    const why = document.createElement("p"); why.className = "why hidden";
    info.append(t, a, m, why, links);
    li.append(art, info);
    if (s.previewUrl) {
      const b = document.createElement("button"); b.className = "play"; b.textContent = "▶"; b.setAttribute("aria-label", `Play preview of ${s.title}`);
      b.addEventListener("click", () => togglePlay(s.previewUrl, b));
      li.append(b);
    }
    ol.append(li);
  }
}
function togglePlay(url, btn) {
  if (audioEl && playingBtn === btn && !audioEl.paused) { audioEl.pause(); btn.textContent = "▶"; return; }
  if (audioEl) audioEl.pause();
  if (playingBtn) playingBtn.textContent = "▶";
  audioEl = new Audio(url); playingBtn = btn;
  audioEl.play().then(() => (btn.textContent = "❚❚")).catch(() => (btn.textContent = "▶"));
  audioEl.onended = () => (btn.textContent = "▶");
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
    llmWorker = new Worker("llm-worker.js?v=13", { type: "module" });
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
    const items = lastSearch.ranked.slice(0, 12).map(({ s }, n) => ({ n: n + 1, s, traits: sharedTraits(seedProf, traitProfile(vecs, stats, s.emb)) }));

    // Always show the plain version first, so there's something useful even without the writer.
    const cards = [...document.querySelectorAll("#resultList .song")];
    items.forEach((it, k) => { const w = cards[k]?.querySelector(".why"); if (w) { w.textContent = templateReason(it.traits); w.classList.remove("hidden"); } });
    const sum = $("explainSummary");
    sum.textContent = `What stands out in your pick: ${seedTraits.slice(0, 3).join(", ")}.`;
    sum.classList.remove("hidden");

    const hasGPU = !!navigator.gpu;
    st.textContent = hasGPU ? "Loading the writing model (about 500 MB the first time, then it's saved)…" : "This browser can't run the writing model quickly, so it uses a smaller one. This can take a minute.";
    const lines = items.slice(0, 6).map((it) => `- "${it.s.title}" by ${it.s.artist}: ${it.traits.join(", ") || "similar overall sound"}`).join("\n");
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
