// Crate: sound-based music discovery that runs in the browser.
function inView(name) {
  return document.querySelector("[data-view][aria-selected=true]").dataset.view === name;
}
const $ = (id) => document.getElementById(id);
// Safari, iOS in-app browsers and iPads requesting desktop sites share
// WebKit's process memory budget. Do not use viewport width as a proxy.
const phoneMode = /iPhone|iPad|iPod|Android|Mobile/i.test(navigator.userAgent) ||
  (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform));
const MODEL_ID = "Xenova/larger_clap_music_and_speech";
const SR = 48000, CHUNK = 480000; // the model listens to 10-second clips at 48 kHz

/* ---------- small helpers ---------- */
// Accents are ignored, but every alphabet counts: "Björk" is "bjork", and "宇多田ヒカル" stays itself.
const norm = (s = "") => s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").normalize("NFC").replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
const searchLinks = (s) => {
  const q = encodeURIComponent(`${s.title} ${s.artist}`);
  return {
    audius: s.audiusPath ? `https://audius.co/${String(s.audiusPath).replace(/^\/+/, "")}` : `https://audius.co/search/tracks/${q}`,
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
function tx(mode, fn, strict = false) {
  if (!dbh) return Promise.resolve();
  return new Promise((res, reject) => {
    const t = dbh.transaction("songs", mode);
    fn(t.objectStore("songs"));
    t.oncomplete = res; t.onabort = strict ? () => reject(t.error) : res;
  });
}
// libVersion goes up whenever the library changes, so anything computed from it knows when to recompute.
let libVersion = 0;
const saveSong = (s) => { songs.set(s.id, s); libVersion++; return tx("readwrite", (st) => st.put(s)); };
// Find a song you already have by title + artist (any release of it), without scanning the whole library.
let keyIndex = null, keyIndexAt = -1;
function songByKey(c) {
  if (keyIndexAt !== libVersion) { keyIndex = new Map(); for (const s of songs.values()) if (!keyIndex.has(songKey(s))) keyIndex.set(songKey(s), s); keyIndexAt = libVersion; }
  return keyIndex.get(songKey(c)) || null;
}
// Artist and song names are read more carefully than they used to be ("Tyler, The Creator" was once "tyler").
// Saved bans, likes and history are renamed to match, so nobody has to hide the same artist twice.
function carryForward() {
  const renamed = new Map();
  for (const s of songs.values()) {
    const was = oldArtistKey(s.artist), now = primaryArtist(s.artist);
    if (was !== now && now) { if (!renamed.has(was)) renamed.set(was, new Set()); renamed.get(was).add(now); }
  }
  let changed = false;
  for (const key of [...taste.banned]) for (const now of renamed.get(key) || []) if (!taste.banned.includes(now)) { taste.banned.push(now); changed = true; }
  for (const [was, name] of Object.entries(taste.liked || {})) {
    const now = primaryArtist(name);
    if (now && now !== was && was === oldArtistKey(name)) { delete taste.liked[was]; taste.liked[now] = name; changed = true; }
  }
  for (const t of taste.hidden || []) if (t.title && t.artist) { const key = recording(t); if (key !== t.key) { t.key = key; changed = true; } }
  for (const list of recentLists) for (const t of list.tracks) if (t.title && t.artist) { t.key = recording(t); t.artistKey = primaryArtist(t.artist); }
  if (changed) try { localStorage.setItem("crate.taste", JSON.stringify(taste)); } catch {}
}
async function loadAll() {
  if (!dbh) return;
  await new Promise((res) => {
    const store = dbh.transaction("songs").objectStore("songs");
    if (phoneMode) {
      const cursor = store.openCursor();
      cursor.onerror = () => res();
      cursor.onsuccess = () => {
        const row = cursor.result;
        if (!row) { libVersion++; res(); return; }
        songs.set(row.key, row.value);
        row.continue();
      };
      return;
    }
    const r = store.getAll();
    r.onsuccess = () => { for (const s of r.result) songs.set(s.id, s); libVersion++; res(); };
    r.onerror = res;
  });
}

/* ---------- the AI model, in a background worker ---------- */
let worker = null, nextId = 1;
const pending = new Map();
const fileProgress = new Map();
function getWorker() {
  if (lite) throw new Error("Open full Crate for audio analysis.");
  if (worker) return worker;
  worker = new Worker(phoneMode ? "worker.js?v=51&mobile=1" : "worker.js?v=51", { type: "module" });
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

// Load models on demand, after the listener chooses an input.
let warm = null;
function warmUp() {
  if (!warm) {
    $("modelBar").classList.remove("hidden");
    $("modelText").textContent = "Getting the listening AI ready…";
    warm = ask("load").then(() => { $("modelBar").classList.add("hidden"); modelReady = true; startHelpers(); keepStorage(); }).catch(error => {
      if (!isCancel(error)) {
        resetAudioWorker();
        throw new Error("Couldn’t load the listening model. Check your connection and try again.");
      }
      throw error;
    });
  }
  return warm;
}

// Cancelling: stop the AI right away by shutting its worker down, then recreate it on demand.
class Cancelled extends Error { constructor() { super("Cancelled"); this.cancelled = true; } }
const isCancel = (e) => !!(e && e.cancelled);
function check(job) { if (job && job.cancelled) throw new Cancelled(); }
function resetAudioWorker() {
  if (worker) { worker.terminate(); worker = null; }
  for (const h of helpers) h.worker?.terminate();
  helpers = []; modelReady = false;
  for (const p of pending.values()) p.reject(new Cancelled());
  pending.clear(); fileProgress.clear(); warm = null;
  $("modelBar").classList.add("hidden");
}
// Stop the current job. A loaded AI is kept: the song it's hearing finishes in a moment and nothing new
// starts, so the next search begins right away. A download still in progress is stopped.
function stopListening() { if (!modelReady) resetAudioWorker(); }
let modelReady = false;
// The model uses one processor core, so on computers with cores to spare a second or third copy listens
// alongside it. Copies load from the browser's saved model, never a second download.
let helpers = [];
const HELPERS = phoneMode ? 0 : navigator.hardwareConcurrency >= 8 && !(navigator.deviceMemory < 8) ? 2 : navigator.hardwareConcurrency >= 4 && !(navigator.deviceMemory < 4) ? 1 : 0;
function startHelpers() {
  if (helpers.length || !HELPERS) return;
  helpers = Array.from({ length: HELPERS }, () => {
    const h = { worker: new Worker("worker.js?v=51", { type: "module" }), ready: false, dead: false };
    const answer = ({ data }) => { const p = pending.get(data.id); if (data.type === "progress" || !p) return; pending.delete(data.id); data.ok ? p.resolve(data.embedding) : p.reject(new Error(data.error)); };
    h.worker.onmessage = answer;
    h.worker.onerror = () => { h.dead = true; for (const id of h.ids) { pending.get(id)?.reject(new Error("helper stopped")); pending.delete(id); } };
    h.ids = new Set();
    h.ask = (type, payload = {}) => new Promise((resolve, reject) => {
      const id = nextId++; h.ids.add(id);
      pending.set(id, { resolve: (v) => { h.ids.delete(id); resolve(v); }, reject: (e) => { h.ids.delete(id); reject(e); } });
      h.worker.postMessage({ id, type, ...payload });
    });
    h.ask("load").then(() => { h.ready = true; nextListener(); }).catch(() => { h.dead = true; h.worker.terminate(); });
    return h;
  });
}

// Phone tasks share one queue. Drop the old WASM heap before switching
// encoders, including when a search moves back from text to audio.
let encoder = null;
function selectEncoder(kind) {
  if (phoneMode && encoder !== kind) {
    if (worker) resetAudioWorker();
    encoder = kind;
  }
}

// Cache exact model inputs only. No audio, titles or search strings on disk.
// Bump this namespace whenever preprocessing, weights or pooling change.
const fingerprintStore = "crate-clap-q8-v1";
let fingerprintDB;
function cachedVector(operation, key, vector) {
  fingerprintDB ||= new Promise((resolve,reject) => {
    const req = indexedDB.open(fingerprintStore, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("vectors").createIndex("created","created");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return fingerprintDB.then(db => new Promise((resolve,reject) => {
    const tx = db.transaction("vectors", operation === "get" ? "readonly" : "readwrite");
    const store = tx.objectStore("vectors");
    let read;
    if (operation === "get") read = store.get(key);
    else if (operation === "clear") store.clear();
    else {
      store.put({vector, created:Date.now()}, key);
      const count = store.count();
      count.onsuccess = () => {
        if (count.result > 512) {
          const keys = store.index("created").getAllKeys(null, 64);
          keys.onsuccess = () => keys.result.forEach(k => store.delete(k));
        }
      };
    }
    tx.oncomplete = () => resolve(read?.result?.vector);
    tx.onabort = () => reject(tx.error);
  }));
}
async function fingerprint(kind, inputs, compute) {
  let key;
  try {
    const hash = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      n => n.toString(16).padStart(2,"0")).join("");
    const hashes = [];
    for (const bytes of inputs) hashes.push(await hash(bytes));
    key = kind + "/" + hashes.join("-");
    const v = await cachedVector("get", key);
    if (v?.length === 512 && Math.abs(dot(v,v)-1) < .001) return v;
  } catch {} // Private browsing or storage pressure must not block analysis.
  const v = await compute();
  if (key && v?.length === 512) try { await cachedVector("put", key, v); } catch {}
  return v;
}
function textVector(text) {
  const run = () => fingerprint("text", [new TextEncoder().encode(text)], () => {
    selectEncoder("text");
    return ask("text", {text});
  });
  return phoneMode ? phoneTask(run) : run();
}

/* ---------- audio ---------- */
async function decodeMono(arrayBuffer) {
  const buf = await new OfflineAudioContext(1, 1, SR).decodeAudioData(arrayBuffer);
  if (buf.numberOfChannels === 1) return buf.getChannelData(0).slice();
  const n = buf.length, mono = new Float32Array(n);
  for (let c = 0; c < buf.numberOfChannels; c++) { const d = buf.getChannelData(c); for (let i = 0; i < n; i++) mono[i] += d[i] / buf.numberOfChannels; }
  return mono;
}
async function decodeToChunks(arrayBuffer, quick = false) {
  const mono = await decodeMono(arrayBuffer);
  const n = mono.length;
  if (n <= CHUNK) return [mono];
  // Previews (~30 s): two clips from the middle. Full songs: three clips at 25/50/75%.
  // For songs met while exploring, one clip ranks almost exactly like two (0.97 agreement over 40 real songs)
  // in half the time. Songs the person picks or adds get the full listen.
  const centers = quick ? [0.35] : n < SR * 40 ? [0.35, 0.65] : [0.25, 0.5, 0.75];
  return centers.map((c) => {
    const start = Math.max(0, Math.min(n - CHUNK, Math.round(n * c - CHUNK / 2)));
    return mono.slice(start, start + CHUNK);
  });
}
function serverOrigin(value) {
  if (!value) return "";
  const u = new URL(value);
  if (u.protocol !== "https:" || u.username || u.password || u.pathname !== "/" || u.search || u.hash)
    throw new Error("Use an HTTPS origin without a path or credentials.");
  return u.origin;
}
let cloud = "", retryCloud = 0;
try { cloud = serverOrigin(localStorage.getItem("crate.server")); } catch {}
$("cloudURL").value = cloud;
$("cloudForm").onsubmit = e => {
  e.preventDefault();
  try {
    const next = serverOrigin($("cloudURL").value.trim());
    localStorage.setItem("crate.server", next);
    cloud = next;
    retryCloud = 0;
    $("cloudState").textContent = cloud ? "Catalog analysis enabled at " + cloud : "Local analysis enabled.";
  } catch (err) { $("cloudState").textContent = err.message; }
};
async function embedAudio(arrayBuffer, catalog = false) {
  const run = async () => embedChunks(await decodeToChunks(arrayBuffer), catalog);
  return phoneMode ? phoneTask(run) : run();
}
// Songs wait in line, and whichever listener is free takes the next one.
const listeners = [], main = { busy: false };
function nextListener() {
  while (listeners.length) {
    const free = !main.busy ? main : helpers.find((h) => h.ready && !h.dead && !h.busy);
    if (!free) return;
    free.busy = true;
    listeners.shift()(free);
  }
}
async function embedChunks(chunks, catalog = false, job = null) {
  const who = await new Promise((resolve) => { listeners.push(resolve); nextListener(); });
  try {
    check(job);
    return await fingerprint("audio", chunks, async () => {
      if (catalog && cloud && Date.now() >= retryCloud) {
        selectEncoder("audio");
        try {
          // Keep the arrays here so a failed request can retry locally.
          return await ask("remote", { chunks, origin: cloud });
        } catch (e) {
          if (isCancel(e)) throw e;
          retryCloud = Date.now() + 120000;
          $("cloudState").textContent = "Server unavailable. Using this device for now.";
        }
      }
      if (who !== main && !who.dead) {
        try { return await who.ask("audio", { chunks }); } catch (e) { if (isCancel(e)) throw e; who.dead = true; who.worker.terminate(); }
      }
      selectEncoder("audio");
      await warmUp();
      return ask("audio", { chunks }, chunks.map(c => c.buffer));
    });
  } finally { who.busy = false; nextListener(); }
}

/* ---------- Apple's public search (JSONP works from any website) ---------- */
let cb = 0;
function jsonp(url) {
  return new Promise((resolve, reject) => {
    const name = `__crate_cb${cb++}`;
    const s = document.createElement("script");
    const timer = setTimeout(() => { cleanup(); window[name] = () => { delete window[name]; }; reject(new Error("Music search timed out")); }, 8000);
    function cleanup() { clearTimeout(timer); delete window[name]; s.remove(); }
    window[name] = (data) => { cleanup(); resolve(data); };
    s.onerror = () => { cleanup(); reject(new Error("Music search is unreachable")); };
    s.src = `${url}&callback=${name}`;
    document.head.append(s);
  });
}
// One shape for songs from any catalog.
const fromApple = (r) => ({
  id: `am:${r.trackId}`, source: "apple", title: r.trackName, artist: r.artistName, album: r.collectionName || "",
  artwork: (r.artworkUrl100 || "").replace("100x100", "200x200"), previewUrl: r.previewUrl || "", appleUrl: r.trackViewUrl || "",
});
const fromDeezer = (t) => (learnWhole(t.artist?.name), { dzArtist: t.artist?.id,
  id: `dz:${t.id}`, source: "deezer", title: t.title, artist: t.artist?.name || "", album: t.album?.title || "",
  artwork: t.album?.cover_medium || "", previewUrl: t.preview || "", appleUrl: "",
});
// The main artist of "A feat. B", "A & B", "A, B", "A x B" or "A with B".
// "Drake, Future & Tems" is led by Drake, but "Simon & Garfunkel" is one act. Names that belong together
// come from this list, from the shapes below, and from Deezer, which lists each act under its own full name.
const wholeNames = new Set(`Simon & Garfunkel;Hall & Oates;Daryl Hall & John Oates;Iron & Wine;Angus & Julia Stone;Mumford & Sons
Belle & Sebastian;Chase & Status;Brooks & Dunn;Above & Beyond;Macklemore & Ryan Lewis;Sam & Dave;Ike & Tina Turner;Sonny & Cher;Peter & Gordon
Crosby, Stills & Nash;Crosby, Stills, Nash & Young;Emerson, Lake & Palmer;Peter, Paul & Mary;Blood, Sweat & Tears;Earth, Wind & Fire
Black Country, New Road;Medeski, Martin & Wood;Seals & Crofts;Captain & Tennille;Loggins & Messina;Ashford & Simpson;Peaches & Herb
Eric B. & Rakim;Pete Rock & C.L. Smooth;Pete Rock & CL Smooth;Dan + Shay;Matt & Kim;Big & Rich;She & Him;Zager & Evans;Jan & Dean;Aly & AJ
Tegan & Sara;Nico & Vinz;Zion & Lennox;Wisin & Yandel;Jowell & Randy;Alexis & Fido;Gabriel & Dresden;Kruder & Dorfmeister;Sly & Robbie
Coheed & Cambria;Now, Now;Oh, Sleeper;Jack & Jack;Love & Rockets;Eli & Fur;Tyler, The Creator;Death Grips;Derek & the Dominos`
  .split(/[;\n]/).map(norm));
const learnWhole = (name) => { if (/[,&+]| x | with /i.test(name)) wholeNames.add(norm(name)); return name; };
const artistHead = (name) => {
  const full = String(name || "").split(/ \(?(?:feat|ft|featuring)\.? /i)[0].trim();
  if (wholeNames.has(norm(full))) return full;
  // "Kool & the Gang", "Florence + the Machine": a backing band is part of the name.
  let at = 0;
  for (const m of full.matchAll(/, | & | \+ | x | X | with |,|&/g)) {
    if (m.index < at) continue;
    const rest = full.slice(m.index + m[0].length);
    if (/[&+]/.test(m[0]) && /^(the|his|her|their|los) /i.test(rest) && !/^the (weeknd|kid laroi|chainsmokers|alchemist|game|dream|roots)\b/i.test(rest)) { at = m.index + m[0].length; continue; }
    const first = full.slice(0, m.index).trim();
    // "Earth, Wind & Fire, Ramsey Lewis": keep a known act that leads a longer credit.
    for (const w of full.matchAll(/, | & | \+ |$/g)) if (w.index > m.index && wholeNames.has(norm(full.slice(0, w.index)))) return full.slice(0, w.index).trim();
    return first || full;
  }
  return full;
};
const primaryArtist = (name) => norm(artistHead(name));
// How older versions of Crate named artists and songs. Only used to carry saved bans, likes and history forward.
const oldNorm = (s = "") => s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const oldArtistKey = (name) => oldNorm(String(name || "").split(/,|&| feat\.?| ft\.?| x | with /i)[0].trim());
// A remix, live take or sped-up edit is a different recording from the original; "(feat. …)", "(Remastered)"
// and "[Explicit]" are not.
const VERSION = /\b(remix(?:es|ed)?|rmx|mix|edit|live|acoustic|unplugged|stripped|demo|instrumental|a ?cappella|karaoke|cover|tribute|sped up|speed up|slowed|reverb|nightcore|8d|orchestral|piano version|session|sessions|performance|version|rework|reprise|interlude|skit)\b/i;
const IMITATION = /karaoke|カラオケ|노래방|tribute to|originally performed|original by|made famous by|in the style of|backing track/i;
const PLAIN = /\b(radio edit|single version|album version|original mix|original version|single edit|explicit|clean|mono|stereo|taylor s version)\b/i;
const versionOf = (title) => (String(title).match(/\([^)]*\)|\[[^\]]*\]|\s[-–—]\s.*$/g) || []).map(norm).filter((b) => VERSION.test(b) && !PLAIN.test(b)).join(" ");
const bareSong = (title) => norm(String(title).replace(/\(.*?\)|\[.*?\]/g, "").replace(/\s[-–—]\s.*$/, (m) => (versionOf(m) || /remaster|version|edit|mono|stereo/i.test(m) ? "" : m))) || norm(title);
const songKey = (c) => { const v = versionOf(c.title); return bareSong(c.title) + (v ? " ~" + v : "") + "|" + primaryArtist(c.artist); };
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
  // Catalogs often list Japanese, Korean or Russian songs under romanized names, so no word will match. Their
  // own search already understood the question: trust its order.
  const foreign = /[^\p{Script=Latin}\p{N}\p{M}\s]/u.test(words.join(" "));
  const rate = (c, i, n, weight) => {
    const hay = norm(`${c.title} ${c.artist}`);
    const tw = norm(c.title).split(" "), aw = norm(c.artist).split(" ");
    let score = 0;
    for (const w of words) {
      if (tw.includes(w) || aw.includes(w)) score += 3;
      else if (near(w, tw) || near(w, aw)) score += 2; // forgive a one-letter typo ("leo" -> "Lelo")
      else if (hay.includes(w)) score += 1;
    }
    // The original before its remixes and live takes, unless that's what was asked for.
    if (versionOf(c.title) && !words.some((w) => VERSION.test(w))) score -= 2;
    if (IMITATION.test(`${c.title} ${c.artist} ${c.album || ""}`) && !/karaoke|tribute|cover/i.test(words.join(" "))) score -= 12;
    if (foreign && c.source !== "audius") score += 7 * (1 - i / n);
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
        const list = d.data || [], want = norm(name);
        for (const a of list) noteFans(a.name, a.nb_fan);
        // Several acts can share a name; the one with listeners is nearly always meant.
        const same = list.filter((a) => norm(a.name) === want);
        const exact = (same.length ? same : list.filter((a) => primaryArtist(a.name) === k)).sort((a, b) => (b.nb_fan || 0) - (a.nb_fan || 0))[0] || null;
        if (exact) noteArtist(exact);
        // Accept a different spelling ("Beyonce Knowles"), never simply whatever came back first.
        const close = list.find((a) => { const n = norm(a.name); return n && (editDistance(n, want) <= (want.length > 7 ? 2 : 1)); }) || null;
        return { exact, first: exact || close };
      })
      .catch(() => { dzArtistMemo.delete(k); return { exact: null, first: null, failed: true }; }));
  }
  return dzArtistMemo.get(k);
}
function deezerRelated(id) {
  if (!dzRelatedMemo.has(id)) {
    dzRelatedMemo.set(id, jsonp(`https://api.deezer.com/artist/${id}/related?limit=40&output=jsonp`)
      .then((d) => { const list = d.data || []; list.forEach(noteArtist); return list; })
      .catch(() => { dzRelatedMemo.delete(id); return []; }));
  }
  return dzRelatedMemo.get(id);
}
// Artists met on Deezer keep their Deezer id: one exact lookup, no chance of a namesake.
const dzIds = new Map();
const noteArtist = (a) => { if (a?.id && a.name) { learnWhole(a.name); dzIds.set(primaryArtist(a.name), a.id); noteFans(a.name, a.nb_fan); } };
// Two acts can share a name. A song from Deezer knows exactly which one it's by, so a small band is never
// swapped for a famous namesake, nor described with the namesake's genres and listeners.
async function overshadowed(s) {
  if (!s?.dzArtist) return false;
  const { exact } = await deezerArtist(artistHead(s.artist));
  return !!exact && exact.id !== s.dzArtist;
}
async function deezerTop(id, key, limit) {
  const top = await jsonp(`https://api.deezer.com/artist/${id}/top?limit=${limit}&output=jsonp`);
  return (top.data || []).filter((t) => t.preview && (t.artist?.id === id || primaryArtist(t.artist?.name) === key)).map(fromDeezer);
}
async function findArtistSongs(artist, count) {
  const want = norm(artist);
  const holiday = (c) => /christmas|x-?mas|santa|jingle|grinch|sleigh|snowman|let it snow|ho ho ho|mistletoe|no[eë]l|navidad|holy night|winter wonderland|rudolph|holiday season/i.test(`${c.title} ${c.album || ""}`);
  const pickSongs = (list) => {
    const seen = new Set(), out = [];
    // An artist's own originals come before remixes, live takes, sped-up edits and the Christmas songs that
    // fill everyone's charts each December.
    const odd = (c) => !!versionOf(c.title) || holiday(c) || IMITATION.test(`${c.title} ${c.artist}`);
    for (const c of [...list.filter((c) => !odd(c)), ...list.filter(odd)]) {
      const k = bareSong(c.title);
      if (seen.has(k)) continue; // skip the same song on a different release
      seen.add(k); out.push(c);
      if (out.length >= count) break;
    }
    return out;
  };
  // Deezer's own artist page first: one exact artist and their fan count. Apple fills in for acts Deezer lacks.
  try {
    if (!dzIds.has(primaryArtist(artist))) await deezerArtist(artist);
    const known = dzIds.get(primaryArtist(artist));
    const list = known ? await deezerTop(known, primaryArtist(artist), Math.max(10, count * 2)) : [];
    if (list.length) return pickSongs(list);
  } catch {}
  const apple = await jsonp(`https://itunes.apple.com/search?entity=song&attribute=artistTerm&limit=${Math.max(50, count * 4)}&term=${encodeURIComponent(artist)}`)
    .then((d) => (d.results || []).filter((r) => r.previewUrl && r.kind === "song").map(fromApple)).catch(() => []);
  const exact = apple.filter((c) => norm(c.artist) === want);
  if (exact.length) return pickSongs(exact);
  // Not on Apple under that name: try Deezer's catalog.
  try {
    const found = await deezerArtist(artist);
    const hit = found.exact || (!apple.length ? found.first : null);
    if (hit) {
      const list = await deezerTop(hit.id, primaryArtist(hit.name), Math.max(10, count * 2));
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
  let added = 0, missed = 0;
  const job = { get cancelled() { return stopFlag; } };
  try {
    for (const name of names) {
      if (stopFlag) break;
      let list = [];
      try { list = await findArtistSongs(name, +$("perArtist").value); } catch {}
      if (!list.length) { log(`${name}: not found on Apple Music or Deezer`, true); continue; }
      log(`${list[0].artist}: listening to ${list.length} songs…`);
      // Adding an artist by hand means they're one of yours, even if Crate had already come across them.
      for (const r of list) { const s = songs.get(r.id); if (s?.discovered) { await saveSong({ ...s, discovered: false }); added++; } }
      const fresh = list.filter((r) => !songs.has(r.id));
      await Promise.all([0, 1, 2].map(async () => {
        for (let r; !stopFlag && (r = fresh.shift());) {
          // One preview that won't load is skipped; the rest carry on.
          try { if (await listenTo(r, job)) added++; else missed++; } catch (e) { if (!isCancel(e)) missed++; }
          updateStat();
        }
      }));
      if (missed >= 5 && !added) { log("Previews aren't loading right now. Check your connection, or add your own music files below.", true); break; }
    }
  } finally {
    adding = false;
    $("addArtists").disabled = false; $("stopAdd").classList.add("hidden");
    log(stopFlag ? `Stopped. Kept the ${added} song${added === 1 ? "" : "s"} already added.` : `Done. Added ${added} song${added === 1 ? "" : "s"}${missed ? `; ${missed} had no preview available` : ""}.`);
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
  if ($("collection").open) renderCollection();
  try { if (!picked.length) renderVibes(); } catch {} // the library may still be loading at startup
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
      id: String(s.id), source: ["file", "deezer", "audius"].includes(s.source) ? s.source : "apple", title: String(s.title || ""), artist: String(s.artist || ""),
      audiusPath: String(s.audiusPath || ""), album: String(s.album || ""), artwork: httpsOnly(s.artwork), previewUrl: httpsOnly(s.previewUrl), appleUrl: httpsOnly(s.appleUrl),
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
    clearArmed = true; $("clearLib").textContent = "Click again to clear library and saved playlists";
    $("clearStatus").textContent = "";
    setTimeout(() => { if (!clearArmed) return; clearArmed = false; $("clearLib").textContent = "Clear library"; }, 4000);
    return;
  }
  clearArmed = false;
  const button = $("clearLib");
  button.disabled = true;
  button.textContent = "Clearing…";
  try {
    await sessionData("readwrite", (lists, index) => { lists.clear(); index.clear(); });
    await tx("readwrite", st => st.clear(), true);
    try { await cachedVector("clear"); } catch {}
    songs.clear(); picked = []; pickWeight.clear(); renderPicked();
    try { Object.keys(localStorage).filter(k => /^crate\.(disc|snow)\./.test(k)).forEach(k => localStorage.removeItem(k)); } catch {}
    breakdowns.clear(); dzArtistMemo.clear(); dzRelatedMemo.clear(); libVersion++;
    await resetClearedSessions();
    updateStat();
    $("clearStatus").textContent = "Library and saved playlists cleared.";
  } catch {
    $("clearStatus").textContent = "Couldn’t finish clearing. Some data may remain. Please try again.";
  } finally {
    button.disabled = false;
    button.textContent = "Clear library";
  }
});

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
function searchFrom(ids, lean = [], focus = []) {
  if (finding) return status("A search is already running. Cancel it first, or wait for it to finish.", true);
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
  if (finding) return status("A search is already running. Cancel it first, or wait for it to finish.", true);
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
    b.onclick = () => { const st = digTrail[i]; digTrail = digTrail.slice(0, i); searchFrom(st.ids, st.lean, st.focus); };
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
    b.onclick = () => { digTrail = []; searchFrom(v.ids, v.w || [], v.focus); };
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
  // Get the AI ready while the person is still typing, so the song they pick is heard right away.
  if (!phoneMode && !warm && q.length > 2 && !navigator.connection?.saveData) warmUp().catch(() => {});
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
    if (!adding && !plBusy) stopListening();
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
let traitVecs = null;
let pendingTraits = null;
function getTraitVecs() {
  if (!pendingTraits) pendingTraits = loadTraitVecs().finally(() => { pendingTraits = null; });
  return pendingTraits;
}
async function loadTraitVecs() {
  if (traitVecs) return traitVecs;
  // Worked out once with this same model and shipped with the site, so nobody downloads the text model for it.
  const res = await fetch("phone-traits.json");
  if (!res.ok) throw new Error("Could not load musical qualities. Check your connection.");
  const {prompts,vecs} = await res.json();
  if (vecs.length !== ALL_TRAITS.length || ALL_TRAITS.some((t,i) => prompts[i] !== t.p))
    throw new Error("Musical qualities changed. Reload Crate.");
  const vectors = vecs.map(fromB64);
  if (!vectors.every(v => v.length === 512 && v.every(Number.isFinite)))
    throw new Error("Could not read musical qualities. Reload Crate.");
  // How a broad mix of real music scores on each quality, so a song is compared with music in general and
  // not only with whatever happens to be in this library. Crate works without it, just less surely.
  try { const base = await (await fetch("trait-baseline.json")).json(); if (base.m.length === vectors.length && base.sd.length === vectors.length) traitBaseline = base; } catch {}
  try { localStorage.removeItem("crate.traits"); } catch {} // the copy older versions made here
  return traitVecs = vectors;
}
// The written description as a point in the same space as the audio: its qualities, blended by strength.
function describedVector(weights, tags, focus, vecs) {
  const mix = new Map(), add = (i, w) => mix.set(i, (mix.get(i) || 0) + w);
  const style = new Map(ALL_TRAITS.map((t, i) => [t, i]).filter(([t]) => t.c === "style").flatMap(([t, i]) => [[norm(t.w), i], [norm(t.p), i]]));
  tags.slice(0, 6).forEach(([t, x]) => { const i = style.get(norm(t)); if (i != null) add(i, 1.2 * x); });
  weights.filter((x) => x.z > 0).slice(0, 6).forEach(({ i, z }) => add(i, Math.min(1.5, z)));
  focus.forEach((i) => add(i, 1.5));
  if (!mix.size) return null;
  const out = new Float32Array(512);
  for (const [i, w] of mix) for (let k = 0; k < 512; k++) out[k] += w * vecs[i][k];
  return unit(out);
}
// How strongly each song shows each trait, compared with every song Crate knows.
// Recomputed automatically whenever the library changes.
let traitStatsCache = null, traitBaseline = null;
const BASELINE_WEIGHT = 300; // counts as this many songs, so a big library slowly takes over
function traitStats(vecs) {
  if (traitStatsCache && traitStatsCache.at === libVersion && traitStatsCache.vecs === vecs) return traitStatsCache.stats;
  const rows = Array.from(songs.values(), s => traitProjection(s.emb, vecs));
  const stats = vecs.map((_, i) => {
    const {m, sd} = spread(rows.map(row => row[i]));
    if (!traitBaseline || vecs !== traitVecs) return {mean:m, sd};
    const n = rows.length, N = n + BASELINE_WEIGHT, bm = traitBaseline.m[i], bs = traitBaseline.sd[i];
    const own = n > 1 ? sd * sd : 0, mean = (n * m + BASELINE_WEIGHT * bm) / N;
    return {mean, sd: Math.sqrt((n * (own + m * m) + BASELINE_WEIGHT * (bs * bs + bm * bm)) / N - mean * mean) || 1};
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
function profileOf(emb, vecs, stats) {
  const raw = traitProjection(emb, vecs);
  const out = new Array(raw.length);
  for (const idx of CAT_IDX) {
    // Some descriptions score high on everything ("indie rock"), so qualities compete on how far above their
    // own average they are, not on the raw score.
    const r = idx.map((i) => (raw[i] - stats[i].mean) / stats[i].sd);
    const m = r.reduce((a, b) => a + b, 0) / r.length;
    const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / r.length) || 1;
    idx.forEach((i, k) => { out[i] = 0.6 * r[k] + 0.4 * ((r[k] - m) / sd); });
  }
  return out;
}

// Measured straight from the audio: tempo, loudness, how much it swings between quiet and loud.
function measureBuffer(buf) {
  const run = async () => measureAudio(await decodeMono(buf));
  return phoneMode ? phoneTask(run) : run();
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
  // Audius serves full MP3s. Limit analysis to roughly 30 seconds at 320 kbps.
  if (s.previewUrl?.startsWith(AUDIUS_API + "/tracks/")) {
    const res = await fetch(s.previewUrl, { headers: { Range: "bytes=0-1199999" },
      signal: AbortSignal.timeout(15000) }).catch(() => null);
    if (!res?.ok) return null;
    if (res.status !== 206 && !(Number(res.headers.get("Content-Length")) > 0 &&
        Number(res.headers.get("Content-Length")) <= 1200000)) {
      await res.body?.cancel();
      return null;
    }
    return res.arrayBuffer();
  }
  // One stuck download must not hold up a search, so each try has a time limit that covers the whole file.
  const get = async (u) => { try { const r = await fetch(u, { signal: AbortSignal.timeout(10000) }); return r.ok ? await r.arrayBuffer() : null; } catch { return null; } };
  const buf = s.previewUrl ? await get(s.previewUrl) : null;
  if (buf) return buf;
  const old = s.previewUrl, u = await freshPreview(s);
  return u && u !== old ? get(u) : null;
}
// Listen to one song (download its preview, let the AI hear it) and add it to the library.
// Returns the saved song, or null when its preview can't be downloaded.
const listening = new Map(); // song id → the listen in progress
const mbWarm = new Set();
// Download a preview and cut it into the clips the AI hears. Done ahead of time while the AI is busy.
async function prepareAudio(r, quick = false) {
  const buf = await fetchPreview(r);
  return buf ? decodeToChunks(buf, quick) : null;
}
function listenTo(r, job, extra = {}, ready = null) {
  if (listening.has(r.id)) return listening.get(r.id);
  const analyze = async () => {
    check(job);
    const chunks = await (ready || prepareAudio(r, !!extra.discovered));
    check(job);
    if (!chunks) return null;
    const emb = await embedChunks(chunks, r.source !== "file", job);
    check(job);
    const s = { ...r, ...extra, emb };
    await saveSong(s);
    // A newly heard artist will need a genre check later: start it now, while the AI keeps listening.
    const name = artistHead(r.artist), key = primaryArtist(r.artist);
    if (extra.discovered && !mbCache[key] && !mbWarm.has(key) && mbWarm.size < 400) { mbWarm.add(key); mbArtist(name).catch(() => {}); }
    return s;
  };
  const p = phoneMode ? phoneTask(analyze) : analyze();
  listening.set(r.id, p);
  p.finally(() => listening.delete(r.id)).catch(() => {});
  return p;
}
// Listen to several songs in turn. One bad preview is skipped; cancelling stops everything.
// The next few previews download and decode while the AI hears the current one, so it never waits on the network.
// One shared queue across related, producer and listener discovery. Queue
// the download too so waiting work retains neither PCM nor response bodies.
let phoneQueue = Promise.resolve();
// If WebKit terminates the tab during inference there is no catch handler.
// On the next launch offer a catalog-only route without retrying the model.
const recoveryKey = "crate.audioInFlight";
const mode = new URLSearchParams(location.search);
let interrupted = false;
try {
  interrupted = phoneMode && Date.now() - Number(localStorage.getItem(recoveryKey)) < 15*60*1000;
  if (interrupted) localStorage.removeItem(recoveryKey);
} catch {}
const lite = mode.has("lite") || interrupted;
let audioTasks = 0, idleRelease;
async function phoneTask(fn) {
  const task = phoneQueue.then(async () => {
    clearTimeout(idleRelease);
    audioTasks++;
    try { localStorage.setItem(recoveryKey,String(Date.now())); } catch {}
    try { return await fn(); }
    finally {
      audioTasks--;
      try { localStorage.removeItem(recoveryKey); } catch {}
      idleRelease = setTimeout(() => {
        if (!audioTasks && !pending.size && !finding && !plBusy && !adding) resetAudioWorker();
      },60000);
    }
  });
  phoneQueue = task.catch(() => {});
  return task;
}
let lightRun = 0;
async function lightSearch(seed) {
  const run = ++lightRun;
  const list = $("lightResults");
  list.replaceChildren();
  status("Looking up related artists…");
  try {
    const query = $("libSearch").value.trim();
    if (!seed && query) seed = (await searchSongs(query,1))[0];
    if (run !== lightRun) return;
    if (!seed) throw new Error("Choose a song to find related artists.");
    $("libSearch").value = seed.title + " — " + seed.artist;
    $("suggest").classList.add("hidden");
    clearTimeout(suggestTimer); suggestSeq++;
    const artist = artistHead(seed.artist);
    const found = await deezerArtist(artist);
    let related = found.exact ? await deezerRelated(found.exact.id) : [];
    if (!related.length && run === lightRun) {
      const info = await mbArtist(artist,false,true);
      if (info.id) related = (await lbSimilar(info.id) || []).map(([name]) => ({name}));
    }
    const seen = new Set([primaryArtist(artist)]);
    const names = related.map(a => a.name).filter(name => {
      const key = primaryArtist(name);
      if (!key || seen.has(key) || taste.banned.includes(key)) return false;
      seen.add(key); return true;
    }).slice(0,12);
    for (let i=0; i<names.length && run===lightRun; i+=2) {
      const pair = await Promise.all(names.slice(i,i+2).map(n => findArtistSongs(n,3).catch(() => [])));
      if (run !== lightRun) return;
      for (const [k,tracks] of pair.entries()) {
        const song = tracks.find(t => primaryArtist(t.artist) === primaryArtist(names[i+k]) && !blocked(t));
        if (!song) continue;
        const row = miniRow(song,list.children.length,song.artist);
        row.querySelector(".thumbs").remove();
        list.append(row);
      }
      status(`Finding artists related to ${artist}…`);
    }
    if (run !== lightRun) return;
    if (!list.children.length) {
      const others = await findArtistSongs(artist,8);
      if (run !== lightRun) return;
      for (const song of others) {
        if (primaryArtist(song.artist) !== primaryArtist(artist) || songKey(song) === songKey(seed) || blocked(song)) continue;
        const row = miniRow(song,list.children.length,song.artist);
        row.querySelector(".thumbs").remove();
        list.append(row);
      }
      if (!list.children.length) throw new Error("No related previews available. Try another artist or open full Crate.");
      return status(`Related artists unavailable. More by ${artist} · Light mode`);
    }
    status(`Artists related to ${artist} · Light mode`);
  } catch (e) { if (run===lightRun) status(e.message,true); }
}
const AHEAD = 4;
async function listenToAll(list, job, extra = {}, skip = null) {
  const todo = list.filter((r) => !songs.has(r.id) && !(skip && skip(r)));
  const ready = [];
  const start = (i) => { if (!phoneMode && i < todo.length && !ready[i]) { ready[i] = prepareAudio(todo[i], !!extra.discovered).catch(() => null); } };
  for (let i = 0; i < AHEAD; i++) start(i);
  for (let i = 0; i < todo.length; i++) {
    check(job);
    start(i + AHEAD);
    const r = todo[i];
    if (songs.has(r.id) || (skip && skip(r))) { ready[i] = null; continue; }
    try { await listenTo(r, job, extra, ready[i]); } catch (e) { if (isCancel(e)) throw e; }
    ready[i] = null;
  }
}
/* Real-world facts, so the breakdown isn't only the listening AI's guess. */
// MusicBrainz: a free, open music database with genre tags from listeners. It allows about one request a second.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let mbChain = Promise.resolve();
// When it stops answering, Crate leaves it alone for a minute and carries on without tags.
let mbMisses = 0, mbRestUntil = 0;
const mbResting = () => Date.now() < mbRestUntil;
function mbGet(url) {
  const p = mbChain.then(async () => {
    for (let i = 0; i < 2 && !mbResting(); i++) {
      if (i) await sleep(1500);
      const data = await fetch(url, { signal: AbortSignal.timeout(6000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (data) { mbMisses = 0; return data; }
      if (++mbMisses >= 4) { mbMisses = 0; mbRestUntil = Date.now() + 60000; }
    }
    return null;
  });
  const rest = () => (mbResting() ? null : sleep(1100));
  mbChain = p.then(rest, rest);
  return p;
}
let mbCache = {};
try { mbCache = JSON.parse(localStorage.getItem("crate.mb")) || {}; } catch {}
const saveMb = () => { try { localStorage.setItem("crate.mb", JSON.stringify(mbCache)); } catch {} };
// Tags that say nothing about the sound. Whole tags only: "band" is junk, "big band" and "lovers rock" are genres.
const JUNK_TAG = /^(seen live|favou?rites?( .*)?|my .*|american|british|english|usa|us|uk|united (states|kingdom)|canad(a|ian)|australian?|swed(en|ish)|german(y)?|french|france|japan(ese)?|korean?|irish|scottish|norwegian|danish|dutch|italian|spanish|brazilian|(fe)?male( (vocal(ist)?s?|singers?|artists?))?|vocal(ist)?s?|singers?|bands?|\d+s?|awesome|beautiful|love|loved|best( .*)?|good|great|\W*)$/i;
const GENERIC_TAG = new Set(["rock", "pop", "electronic", "alternative", "indie", "dance", "experimental", "instrumental"]);
// Genre tags for an artist: [[tag, weight 0-1], ...] plus the year they started. Cached on this device.
const mbAsking = new Map(), mbFailed = new Map();
async function mbArtist(name, curated = false, needId = false) {
  const key = primaryArtist(name);
  const known = () => { const h = mbCache[key]; return h && (!curated || h.cur) && (!needId || "id" in h) ? h : null; };
  if (known()) return known();
  // Two steps often ask about the same artist at once: share the answer.
  if (mbAsking.has(key)) { await mbAsking.get(key).catch(() => {}); if (known()) return known(); }
  if (mbResting() || Date.now() - (mbFailed.get(key) || 0) < 120000) return mbCache[key] || { tags: [], begin: null, failed: true };
  const p = askMbArtist(name, key, curated);
  mbAsking.set(key, p);
  try { const out = await p; if (out.failed) mbFailed.set(key, Date.now()); return out; }
  finally { if (mbAsking.get(key) === p) mbAsking.delete(key); }
}
async function askMbArtist(name, key, curated) {
  const d = await mbGet(`https://musicbrainz.org/ws/2/artist/?query=${encodeURIComponent(`artist:"${name.replace(/"/g, "")}"`)}&fmt=json&limit=5`);
  if (!d) return { tags: [], begin: null, failed: true };
  // Only this artist, under this name or a listed alias. A near miss brings the wrong genres with it.
  const named = (x) => norm(x.name) === norm(name) || primaryArtist(x.name) === key || (x.aliases || []).some((y) => norm(y.name) === norm(name));
  const a = (d.artists || []).filter(named).sort((x, y) => (y.tags?.length || 0) - (x.tags?.length || 0) || y.score - x.score)[0] || null;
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

// What was measured outranks what the AI guessed: a 144 BPM song isn't "slow" and a quiet mix isn't "punchy
// and loud". This corrected reading is what gets shown, offered as qualities and matched.
function groundProfile(profile, m, tags = []) {
  const out = profile.slice(), low = (...words) => ALL_TRAITS.forEach((t, i) => { if (words.includes(t.w)) out[i] = Math.min(out[i], 0); });
  if (m?.bpm >= 120) low("very slow", "slow", ...(m.bpm >= 125 ? ["mid-tempo"] : []));
  else if (m?.bpm && m.bpm < 90) low("fast and upbeat", "high-energy");
  if (m?.loud < -14) low("punchy and loud"); else if (m?.loud > -9) low("open and spacious", "sparse and minimal");
  // Listeners' genre tags beat the AI's genre guess: raise the styles they name, quiet the ones they don't.
  if (tags.length) {
    const named = new Map(tags.map(([t, x]) => [norm(t), x]));
    ALL_TRAITS.forEach((t, i) => { if (t.c === "style") { const x = named.get(norm(t.w)) ?? named.get(norm(t.p)); out[i] = x != null ? Math.max(out[i], 0.6 + x) : Math.min(out[i], 0); } });
  }
  // Two opposites can't both describe one song: keep the clearer one.
  for (const [a, b] of OPPOSITES) {
    const i = ALL_TRAITS.findIndex((t) => t.w === a), j = ALL_TRAITS.findIndex((t) => t.w === b);
    if (i >= 0 && j >= 0 && out[i] > 0 && out[j] > 0) out[out[i] < out[j] ? i : j] = 0;
  }
  return out;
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
    const truth = s.source === "file" || await overshadowed(s) ? { tags: [], begin: null } : await Promise.race([mbArtist(artistHead(s.artist), true), sleep(4500).then(() => ({ tags: [], begin: null, failed: true }))]);
    const vecs = await getTraitVecs();
    const stats = traitStats(vecs);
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
    const profile = groundProfile(profileOf(s.emb, vecs, stats), mm, truth.tags);
    return { ...composeBreakdown(s, profile, Object.keys(mm).length ? mm : null, truth.tags), profile, tags: truth.tags, untagged: !!truth.failed, year: +s.year || null, title: s.title, artist: s.artist };
  })();
  breakdowns.set(id, p);
  // Read without its genre tags (that service was slow): look again next time.
  p.then((b) => { if (b.untagged) breakdowns.delete(id); }, () => breakdowns.delete(id));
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
    const btn = document.createElement("button"); btn.className = "small"; btn.textContent = "Write this up as a review (downloads a 500 MB writing AI once)";
    btn.addEventListener("click", () => writeReview(b, body, btn));
    body.append(btn);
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
  const context = (g.adj || 0) + scale * ((g.producer ? 0.15 : 0) + 0.25 * (g.listeners?.strength || 0) + 0.45 * (g.votes || 0));
  return g.score + Math.min(0.65 * scale, context)
    + tuneBonus(g, tune, scale)
    // Nobody needs an app to find a stadium act: past 100,000 fans, bigger names need a closer match.
    - (g.isNew && fans[g.key] > 1e5 ? scale * 0.5 * Math.min(1.7, Math.log10(fans[g.key] / 1e5)) : 0)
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
  const likes = !paused && localPreference(taste.likes, target, exclude, rows, true);
  const passes = !paused && localPreference(taste.passes, target, exclude, rows, false);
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
async function pickArtists(target, exclude, seedKeys, lvl = ANY, desc = null, skip = new Set(), n = ARTISTS, targets = null, job = null, wait = 5000) {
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
    .map((g) => ({ ...g, isNew: !mine.has(g.key), votes: desc?.votes?.get(g.key) || 0, producer: desc?.producers?.get(g.key) || null, listeners: desc?.listeners?.get(g.key) || null }));
  if (tune) tune.mid = medianBegin(groups);
  groups.sort((a, b) => rank(b) - rank(a));
  const vouched = (g) => g.producer || g.votes >= 0.5 || (g.listeners && g.listeners.strength >= 0.15);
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
    if (wait) for (let i = 0; i < names.length; i += 25) { await lookupFans(names.slice(i, i + 25)); check(job); }
    const fit = fresh.filter((g) => fitsLevel(g.key, lvl));
    shortBy = Math.max(0, ARTISTS_WANTED - fit.length);
    // Not enough at this level yet: fill with the smallest of the rest, so there's still something to hear.
    const rest = fresh.filter((g) => !fit.includes(g)).sort((a, b) => (fans[a.key] ?? 9e9) - (fans[b.key] ?? 9e9));
    fresh = [...fit, ...rest.slice(0, shortBy)];
  }
  // Same general sound means the same kind of music. Going down the list, check each artist's genre tags
  // (and era) against your song's, until there are enough that fit: nobody unchecked reaches the list.
  if (desc?.tags?.length && fresh.length) {
    // An artist nobody has tagged yet is neither helped nor hurt: small new artists are who Crate is for.
    // One from a different genre, or from another era with no genre in common, is dropped unless listeners
    // or a shared producer vouch for it.
    const bonus = (g) => (g.genre == null ? 0 : 1.4 * (g.genre - 0.3)) - (g.era != null && g.era > 25 ? 0.5 : 0);
    const clash = (g) => !vouched(g) && ((g.genre != null && g.genre < 0.1) || (g.era != null && g.era > 25 && (g.genre == null || g.genre < 0.2)));
    // Tags are a refinement, so they get a few seconds at most: whoever isn't tagged by then is judged on sound.
    const passed = [], checked = [], unsure = [], until = Date.now() + wait;
    for (const g of fresh) {
      if (passed.length >= ARTISTS_WANTED + 4 || checked.length >= CHECK) break;
      check(job);
      const left = until - Date.now();
      const info = mbCache[g.key] || (wait && left > 0 ? await Promise.race([mbArtist(g.name), sleep(left)]) : null) || { tags: [], begin: null, failed: true };
      check(job);
      g.genre = genreSim(desc.tags, info.tags);
      g.era = info.begin && desc.year ? Math.abs(info.begin - desc.year) : null;
      g.begin = info.begin || null;
      g.unknown = !info.failed && info.found === false; // MusicBrainz has never heard of this name
      g.adj = vouched(g) ? Math.max(0, scorer.scale * bonus(g)) : scorer.scale * bonus(g);
      checked.push(g);
      // MusicBrainz didn't answer in time (it limits how fast it can be asked): unchecked, so only used if needed.
      if (info.failed && !vouched(g) && !g.votes) unsure.push(g);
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
    if (job.until && Date.now() > job.until) return;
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
    const d = await deezerArtist(name);
    if (!d.failed && !(primaryArtist(name) in fans)) fans[primaryArtist(name)] = -1; // -1 = unknown size
  }));
  saveFans();
}
const fitsLevel = (key, lvl) => lvl.max === Infinity || (key in fans && fans[key] >= 0 && fans[key] <= lvl.max);
const fanText = (n) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M fans` : n >= 1e3 ? `${Math.round(n / 1e3)}K fans` : `${n} fans`;

/* ---------- discovering new artists (Deezer's free related-artists data, Apple previews) ---------- */
// Every source below only suggests names, which costs a request or two. The scout adds up the suggestions
// and listens to the most promising artists first, one song each, so a good list builds from the first
// few seconds and no time goes to artists nobody vouched for.
const SCOUT = phoneMode ? { artists: 14, enough: 8, ms: 40000, ahead: 1 } : { artists: 34, enough: 15, ms: 24000, ahead: 6 };
function makeScout(job, { lvl = ANY, seedKeys = new Set(), limit = SCOUT.artists, onHeard = null } = {}) {
  const found = new Map(), mine = myArtists(), recent = recentExclusions(), have = songsByArtist();
  const started = Date.now();
  let open = true, wake = [], heard = 0;
  const poke = () => { wake.forEach((f) => f()); wake = []; };
  const ready = (c) => !c.started && !have.has(c.key);
  // Listening time goes to artists worth discovering, so the very famous wait behind equally good smaller ones.
  const worth = (c) => c.votes - 0.4 * Math.min(1.7, Math.max(0, Math.log10((fans[c.key] || 1) / 1e5)));
  const best = () => { let top = null; for (const c of found.values()) if (ready(c) && (!top || worth(c) > worth(top))) top = c; return top; };
  const full = () => heard >= limit || (heard >= SCOUT.enough && Date.now() - started > SCOUT.ms);
  async function hear(c) {
    if (lvl.max !== Infinity) { if (!(c.key in fans)) await lookupFans([c.name]); if (!fitsLevel(c.key, lvl)) return false; }
    const list = c.track ? [fromDeezer(c.track)] : await findArtistSongs(c.name, 5);
    const options = list.filter((r) => primaryArtist(r.artist) === c.key && !blocked(r) && !recent.tracks.has(recording(r)));
    // A guest spot by the artist they already like isn't much of a discovery: another song first.
    const guest = (r) => [...seedKeys].some((k) => k.length > 2 && ` ${norm(r.title)} `.includes(` ${k} `));
    options.sort((a, b) => guest(a) - guest(b));
    for (const r of options.slice(0, 2)) if (songs.has(r.id) || await listenTo(r, job, { discovered: true, foundVia: c.via })) return true;
    return false;
  }
  async function lane() {
    let idle = 0;
    while (!full()) {
      check(job);
      const c = best();
      if (!c) {
        if (!open && ![...found.values()].some((x) => x.busy)) return;
        // Plenty heard and nothing new to try: don't sit waiting for a slow source.
        if (heard >= SCOUT.enough && ++idle > 5) return;
        await new Promise((r) => { wake.push(r); setTimeout(r, 400); });
        continue;
      }
      idle = 0;
      c.started = c.busy = true;
      try { const ok = await hear(c); check(job); if (ok) { heard++; updateStat(); await onHeard?.(heard, c); } }
      catch (e) { if (isCancel(e)) throw e; }
      finally { c.busy = false; poke(); }
    }
  }
  return {
    job, found, lvl,
    get heard() { return heard; },
    add(name, votes, via, track = null) {
      const key = primaryArtist(name);
      if (!key || seedKeys.has(key) || mine.has(key) || taste.banned.includes(key) || recent.artists.has(key) || key === "various artists") return;
      const c = found.get(key) || { key, name: artistHead(name), votes: 0, via, track: null };
      c.votes += votes; c.track ||= track;
      found.set(key, c); poke();
    },
    // How strongly the sources agree on each artist, 0 to 1. Feeds the ranking alongside the sound itself.
    votes: () => new Map([...found].map(([k, c]) => [k, Math.min(1, c.votes / 1.6)])),
    close() { open = false; poke(); },
    // Finish as soon as enough artists are heard, even if a slow source is still looking.
    async run(sources) {
      const all = Promise.resolve(sources).finally(() => { open = false; poke(); });
      all.catch(() => {});
      await Promise.all(Array.from({ length: SCOUT.ahead }, lane));
      await Promise.race([all, sleep(1500)]);
      check(job);
    },
  };
}
const DISCOVER_ARTISTS = 20;
// Deezer's "related artists", closest first.
async function discoverFrom(scout, seedArtists, lvl = ANY, exactly = {}) {
  const { job } = scout;
  await Promise.all(seedArtists.slice(0, MAX_PICKS).map(async (artist) => {
    try {
      let id = exactly[artist];
      if (!id) { const found = await deezerArtist(artist); id = (found.exact || found.first)?.id; }
      check(job);
      if (!id) return;
      const pool = await deezerRelated(id);
      const suggest = (list, top) => list.filter((a) => a.nb_fan <= lvl.max).slice(0, DISCOVER_ARTISTS)
        .forEach((a, i) => scout.add(a.name, top - 0.6 * top * i / DISCOVER_ARTISTS, "related"));
      suggest(pool, 1);
      const small = Math.min(lvl.max, 3e5);
      if (pool.filter((a) => a.nb_fan <= small).length < 8) {
        // A famous song's neighbors are all famous too: look one step further, through the smallest of them.
        const via = [...pool].sort((x, y) => x.nb_fan - y.nb_fan).slice(0, 5);
        for (const list of await Promise.all(via.map((a) => deezerRelated(a.id)))) suggest(list.filter((a) => a.nb_fan <= small), 0.8);
      }
      // Searched this before? The nearest artists were just shown, so go on through the closest of them rather
      // than drifting to a different sound.
      const seen = recentExclusions().artists;
      if (pool.slice(0, DISCOVER_ARTISTS).filter((a) => seen.has(primaryArtist(a.name))).length >= 4)
        for (const list of await Promise.all(pool.filter((a) => seen.has(primaryArtist(a.name))).slice(0, 6).map((a) => deezerRelated(a.id)))) suggest(list, 0.85);
      saveFans();
    } catch (e) { if (isCancel(e)) throw e; } // discovery is a bonus; never block the search on it
  }));
}

/* ---------- finding artists from the description itself ---------- */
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
async function discoverByDescription(scout, profile, tags = [], year = null, asked = null) {
  const { job } = scout;
  const g = nameTags(tags, 3);
  const dec = year ? `${String(Math.floor(year / 10) * 10).slice(2)}s` : "";
  const queries = asked ? asked : g.length ? [...new Set([dec && `${dec} ${g[0]}`, g[0], dec && g[1] && `${dec} ${g[1]}`, g[1], g[2]].filter(Boolean))].slice(0, 4) : descQueries(profile);
  const counts = new Map(), byArtist = new Map();
  const ids = new Set();
  check(job);
  const searches = await Promise.allSettled(queries.map((q) => jsonp(`https://api.deezer.com/search/playlist?q=${encodeURIComponent(q)}&limit=3&output=jsonp`)));
  check(job);
  for (const r of searches) for (const p of (r.value?.data || []).slice(0, 2)) if (p.id) ids.add(String(p.id));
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
  // Famous songs land on every playlist, so this can only nudge an artist other sources also suggest.
  // Artists on several matching playlists first; ties keep the playlists' own order, so results are repeatable.
  [...byArtist.entries()].map(([k, t], i) => ({ t, c: counts.get(k), i })).sort((a, b) => b.c - a.c || a.i - b.i).slice(0, 40)
    .forEach(({ t, c }) => scout.add(t.artist.name, 0.1 + 0.1 * Math.min(3, c), "playlist", t));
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
async function discoverByProducers(scout, seeds) {
  const { job } = scout;
  const links = new Map(), credits = [];
  const list = seeds.filter(Boolean).slice(0, 6), until = Date.now() + 30000;
  let k = 0;
  for (const s of list) {
    if (Date.now() > until) break; // Wikidata is slow today: the rest of the search matters more
    check(job);
    k++;
    const ps = await producersOf(s.title, s.artist);
    check(job);
    for (const p of ps || []) {
      credits.push({ song: s, name: p.name });
      for (const n of p.artists) { const key = primaryArtist(n); if (key && !links.has(key)) links.set(key, { producer: p.name, name: n }); }
    }
  }
  // A producer's whole client list is a wide net, so each name counts for a little until something else agrees.
  [...links.values()].slice(0, 30).forEach((v, i) => scout.add(v.name, (0.4 - 0.008 * i) * (1 + 0.2 * sourceShift()), "producer"));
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
async function discoverByListeners(scout, seedNames) {
  const { job } = scout;
  const links = new Map();
  const seeds = [...new Map(seedNames.filter(Boolean).map((n) => [primaryArtist(n), artistHead(n)])).values()].slice(0, 5);
  let k = 0;
  for (const name of seeds) {
    check(job);
    k++;
    const info = await mbArtist(name, false, true);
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
  for (const key of new Set(seeds.map(primaryArtist))) links.delete(key);
  [...links.values()].sort((a, b) => b.strength - a.strength).slice(0, 30)
    .forEach((v) => scout.add(v.name, (0.3 + 0.9 * Math.min(1, v.strength)) * (1 - 0.1 * sourceShift()), "audience"));
  return new Map([...links].map(([key, v]) => [key, { strength: Math.min(1, v.strength), seed: v.seed }]));
}
// Method 2: follow the vibe outward from the best new matches to the artists related to them.
async function snowball(scout, groups, lvl) {
  const seeds = groups.filter((g) => g.isNew).slice(0, 3);
  await Promise.all(seeds.map(async (g) => {
    try {
      const found = await deezerArtist(g.name);
      if (!found.exact) return;
      const pool = (await deezerRelated(found.exact.id)).filter((a) => a.nb_fan <= lvl.max).slice(0, 12);
      pool.forEach((a, i) => scout.add(a.name, 0.5 - 0.025 * i, "snowball"));
    } catch (e) { if (isCancel(e)) throw e; }
  }));
  saveFans();
}
// Method 5: remember who you've been shown, so repeat searches surface new artists.
let shownBefore = {};
try { shownBefore = JSON.parse(localStorage.getItem("crate.shown")) || {}; } catch {}
// One entry per generated list. Enrichment and slider redraws belong to that same list.
const ARTIST_WINDOW = 5, SONG_WINDOW = 20;
const HISTORY_KEY = "crate.recentLists";
let recentLists = [];
try {
  const saved = JSON.parse(localStorage.getItem(HISTORY_KEY));
  if (Array.isArray(saved)) recentLists = saved.filter(x => Array.isArray(x?.tracks)).slice(-SONG_WINDOW);
} catch {}
function recording(s) {
  const title = s.title.replace(/\s+[-–—]\s+(?:(?:19|20)\d\d\s+)?remaster(?:ed)?.*$/i, "");
  const key = songKey({title, artist:s.artist});
  return key.startsWith("|") ? title.trim().toLowerCase() + key : key;
}
function hiddenTrack(s) {
  if (taste.passes.includes(s.id)) return true;
  if (!taste.hidden?.length) return false;
  const key = recording(s);
  return taste.hidden.some(t => t.key === key);
}
function blocked(s) {
  return taste.banned.includes(primaryArtist(s.artist)) || hiddenTrack(s);
}
function recentExclusions() {
  const artists = new Set(), tracks = new Set();
  recentLists.forEach((list, i) => {
    for (const t of list.tracks) {
      tracks.add(t.key);
      if (i >= recentLists.length - ARTIST_WINDOW) artists.add(t.artistKey);
    }
  });
  return {artists, tracks};
}
function persistHistory() {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(recentLists));
    localStorage.setItem("crate.shown", JSON.stringify(shownBefore));
  } catch {
    $("historyStatus").textContent = "Browser storage is full. New history may only last this visit.";
  }
}
function rememberList(state, kind, tracks) {
  if (!tracks.length) return;
  if (!state.batch) {
    state.batch = {kind, tracks: []};
    recentLists.push(state.batch);
    recentLists = recentLists.slice(-SONG_WINDOW);
  }
  const list = state.batch;
  if (!recentLists.includes(list)) return;
  const keys = new Set(list.tracks.map(t => t.key));
  const artists = new Set(list.tracks.map(t => t.artistKey));
  const before = keys.size;
  for (const s of tracks) {
    const key = recording(s), artistKey = primaryArtist(s.artist);
    if (keys.has(key)) continue;
    keys.add(key);
    list.tracks.push({key, artistKey, artist:s.artist, title:s.title});
    if (!artists.has(artistKey)) {
      artists.add(artistKey);
      shownBefore[artistKey] = (shownBefore[artistKey] || 0) + 1;
    }
  }
  if (keys.size !== before) persistHistory();
}
function artistButton(key, name) {
  const b = document.createElement("button");
  b.className = "linkish hideArtist";
  b.dataset.artist = key;
  b.setAttribute("aria-label", "Hide artist " + name);
  b.onclick = () => {
    if (taste.banned.includes(key)) restoreArtist(key);
    else tasteBan(key);
  };
  paintArtistBlock(b);
  return b;
}
function paintArtistBlock(b) {
  const hidden = taste.banned.includes(b.dataset.artist);
  b.setAttribute("aria-pressed", String(hidden));
  b.textContent = hidden ? "Artist hidden · Undo" : "Hide artist";
}
function restoreArtist(key) {
  taste.banned = taste.banned.filter(k => k !== key);
  saveTaste();
}
function refreshHistoryControls() {
  document.querySelectorAll(".hideArtist").forEach(paintArtistBlock);
  const list = $("hiddenPicks");
  list.replaceChildren();
  function add(label, restore) {
    const li = document.createElement("li"), button = document.createElement("button");
    button.textContent = "Restore";
    button.setAttribute("aria-label", "Restore " + label);
    button.onclick = restore;
    li.append(label, button);
    list.append(li);
  }
  for (const key of taste.banned) add(key, () => restoreArtist(key));
  for (const t of taste.hidden || []) add(t.title + " — " + t.artist, () => tasteMark(t, null));
  if (!list.children.length) list.textContent = "No artists or songs hidden.";
}
$("exportHistory").onclick = () => {
  const lists = recentLists.map(list => ({
    kind:list.kind, tracks:list.tracks.map(({title,artist}) => ({title,artist}))
  }));
  const url = URL.createObjectURL(new Blob([JSON.stringify({artistCounts:shownBefore, lists},null,2)], {type:"application/json"}));
  const a = document.createElement("a");
  a.href = url; a.download = "crate-recommendations.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
};
$("clearRecent").onclick = () => {
  recentLists = [];
  persistHistory();
  $("historyStatus").textContent = "Repeat limits cleared. Ratings and hidden artists are unchanged.";
};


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
    stopListening();
    findJob.stop?.();
    try { await findRun; } catch {}
  }
  let done;
  findRun = new Promise((r) => (done = r));
  let target, targets = null, exclude = new Set(), descProfile = null, descTags = [], descYear = null;
  $("sameS").classList.add("hidden"); $("sameList").textContent = "";
  const job = (findJob = { cancelled: false, automatic });
  // Cancelling answers at once, even while a music service is still thinking.
  const stopped = new Promise((_, no) => { job.stop = () => no(new Cancelled()); });
  stopped.catch(() => {});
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
    await Promise.race([stopped, (async () => {
    const mode = tab, lvl = levelNow(), text = $("desc").value.trim();
    let suggest = null; // where to look for artists, once there's a sound to match
    if (mode === "lib") {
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
      focus = [...focusTraits];
      picked.forEach((id) => exclude.add(id));
    } else if (mode === "file") {
      if (!seedFile) throw new Error("Choose a song file first.");
      status("Listening to your file…");
      target = await embedAudio(await seedFile.arrayBuffer());
      check(job);
      try {
        const vecs = await getTraitVecs();
        const stats = traitStats(vecs);
        let m = null; try { m = await measureBuffer(await seedFile.arrayBuffer()); } catch {}
        descProfile = groundProfile(profileOf(target, vecs, stats), m);
        showFileBreakdown({ ...composeBreakdown({ title: seedFile.name.replace(/\.[^.]+$/, ""), artist: "your file" }, descProfile, m), profile: descProfile, title: seedFile.name, artist: "your file" });
      } catch (e) { if (isCancel(e)) throw e; }
      check(job);
    } else {
      if (!text) throw new Error("Describe the sound you're after.");
      status("Reading your description…");
      try { target = await textVector(text); } catch (error) {
        if (isCancel(error)) throw error;
        const ids = traitsForWords(text.toLowerCase());
        if (!ids.length) throw new Error("Try a specific musical quality, like jazz, acoustic guitar or dreamy vocals.");
        const vecs = await getTraitVecs();
        target = average(ids.map(i => vecs[i]));
      }
      check(job);
    }
    const seedIds = mode === "lib" ? [...picked] : [];
    const seedSongs = seedIds.map((id) => songs.get(id)).filter(Boolean);
    const seedKeys = new Set(seedSongs.map((s) => primaryArtist(s.artist)));
    const vecs = await getTraitVecs();
    check(job);
    const spread = () => targets && blendMode === "each";
    const label = mode === "lib" ? seedSongs.map((s) => `"${s.title}" by ${s.artist}`).join(", ") : mode === "file" ? `the file "${seedFile.name}"` : `the description "${text}"`;
    // Rank whatever has been heard so far. The first lists use only what's already known; the last one may
    // wait a few seconds for genre tags.
    let state = null, busy = false, lastDraw = 0;
    const rank = async (final) => {
      if (mode === "lib") ({ target, targets } = seedVectors()); // the seed's own fingerprint sharpens as its second clip is heard
      const weights = descProfile ? withTaste(descWeights(descProfile, descTags.length > 0)) : [];
      const desc = { vecs, focus, weights, textEmb: describedVector(descProfile ? descWeights(descProfile, descTags.length > 0) : [], descTags, focus, vecs),
        tags: descTags, year: descYear, many: seedIds.length > 1, producers: prodLinks, listeners: lbLinks, votes: scout.votes(), tune: activeTune() };
      const useDesc = mode !== "text" || focus.length ? desc : null;
      const pickN = spread() ? DISCOVER_N + 8 : DISCOVER_N;
      const r = await pickArtists(target, exclude, seedKeys, lvl, useDesc, undefined, pickN, targets, job, final ? 3500 : 0);
      check(job);
      // While filling in, show only artists new to the listener: the ones they know are a last resort.
      // Artists left over from other searches need to be a clear match to appear this early.
      if (!final) r.groups = r.groups.filter((g) => g.isNew && (scout.found.has(g.key) || g.songs[0].sim >= r.scorer.mean + 1.2 * r.scorer.scale));
      let groups = spread() ? shareOut(r.groups, seedIds, DISCOVER_N) : r.groups.slice(0, DISCOVER_N);
      const first = !state;
      if (first) state = { skip: new Set(), seedIds, seedKeys, lvl, isText: mode === "text", groups: [], early: true, touched: false };
      const kept = state.touched ? state.groups.length : 0;
      // Once someone is playing or rating, nothing they can see moves: better finds join at the end.
      if (kept) { const have = new Set(state.groups.map((g) => g.key)); groups = [...state.groups, ...groups.filter((g) => !have.has(g.key))].slice(0, DISCOVER_N); }
      Object.assign(state, { recent: r.recent, scorer: r.scorer, pool: r.pool, shortBy: r.shortBy, groups, exclude, desc: useDesc, target, targets, blend: targets ? blendMode : null, early: !final });
      if (!groups.length) return;
      lastSearch = { target, state, mode, seedLabel: label };
      renderResults(state, null, kept);
      if (!job.shown) { job.shown = true; job.firstAt = Date.now(); $("autoNotice").textContent = ""; if (inView("search") && !job.quiet) showFirst(); }
    };
    const scout = makeScout(job, { lvl, seedKeys, onHeard: async (n) => {
      if (job.cancelled) return;
      status(state?.groups.length ? `${state.groups.length} good match${state.groups.length === 1 ? "" : "es"} so far. Still listening (${n} new artists heard)…` : `Listening to artists like yours (${n} heard)…`);
      if (n === 8 && state?.groups.length) snowballing = snowball(scout, state.groups, lvl).catch(() => {});
      if (n < 3 || busy || (Date.now() - lastDraw < 1200)) return;
      busy = true;
      try { await rank(false); } finally { busy = false; lastDraw = Date.now(); }
    } });
    let snowballing = null;
    const sources = [];
    if (mode === "lib") {
      status(seedIds.length > 1 ? "Finding artists who share these songs' sound…" : "Finding artists who share this song's sound…");
      const described = (async () => {
        const bs = (await Promise.allSettled(seedIds.map((id) => describeSong(id)))).flatMap((r, i) => r.status === "fulfilled" ? [{ b: r.value, id: seedIds[i] }] : []);
        if (!bs.length) return;
        descProfile = blendProfiles(bs.flatMap(({ b, id }) => Array(pickWeight.get(id) || 1).fill(b.profile)));
        descTags = mergeTags(bs.map(({ b }) => b.tags || []).filter((t) => t.length));
        const ys = bs.map(({ b }) => b.year).filter(Boolean);
        descYear = ys.length ? Math.round(ys.reduce((a, b) => a + b, 0) / ys.length) : null;
        check(job);
        saveVibe([...seedIds], focus);
        await discoverByDescription(scout, descProfile, descTags, descYear);
      })();
      sources.push(described,
        discoverFrom(scout, [...new Set(seedSongs.map((s) => s.artist))], lvl, Object.fromEntries(seedSongs.filter((s) => s.dzArtist).map((s) => [s.artist, s.dzArtist]))),
        discoverByProducers(scout, seedSongs).then((x) => { prodLinks = x.links; prodCredits = x.credits; }),
        Promise.all(seedSongs.map(async (s) => await overshadowed(s) ? null : s.artist)).then((names) => discoverByListeners(scout, names)).then((x) => { lbLinks = x; }));
    } else if (mode === "file") {
      status("Finding artists who share this sound…");
      if (descProfile) sources.push(discoverByDescription(scout, descProfile));
    } else {
      status("Finding artists that fit your description…");
      const words = traitsForWords(text.toLowerCase()).map((i) => ALL_TRAITS[i].w);
      sources.push(discoverByDescription(scout, [], [], null, [...new Set([text.slice(0, 60), ...words.slice(0, 2), words.length > 1 ? words.slice(0, 2).join(" ") : ""].filter(Boolean))].slice(0, 4)));
    }
    await scout.run(Promise.allSettled(sources));
    if (snowballing) await Promise.race([snowballing, sleep(500)]);
    while (busy) await sleep(20);
    status(job.shown ? "Checking the final order…" : "Choosing your picks…");
    await rank(true);
    if (!state?.groups.length) throw new Error("No fresh matches yet. Try another song, or clear recent lists under Library → Recommendation history.");
    const { groups, shortBy } = state;
    find.disabled = false;
    find.removeAttribute("aria-busy");
    // The list is ready to use. A little more listening sharpens which song represents each artist.
    job.until = Date.now() + 40000;
    await deepen(state, job, DISCOVER_HEAR);
    await deepenTop(state, job);
    if (seedIds.length) await sameArtistsDiscover(state, job);
    const nNew = groups.filter((g) => g.isNew).length;
    const blend = (mode === "lib" && picked.length > 1 ? `${BLEND[blendMode].label}: ${picked.length} songs. ` : "") + (lvl.max !== Infinity ? `${lvl.label}. ` : "") +
      (shortBy ? `Only found ${DISCOVER_N - shortBy} artists that small so far, so the rest are the smallest close matches. ` : "");
    const prodNote = prodCredits.length ? ` Producer credits used: ${listWords([...new Set(prodCredits.map((c) => c.name))].slice(0, 4))}.` : "";
    status(nNew === groups.length ? `${blend}${groups.length} artists new to you, each with their songs ranked by how much you're likely to like them.${prodNote}` :
      `${nNew} new artists, plus ${groups.length - nNew} you know because Crate hasn't found enough new ones yet. Searching from more songs grows the pool.`);
    })()]);
  } catch (e) {
    if (findJob !== job) return; // replaced by a newer search; let that one report
    // Whatever is on screen when a search stops early is the finished list.
    const st = lastSearch?.state;
    if (job.shown && st?.early) { st.early = false; if (inView("search")) renderResults(st); }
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
// Bring the first picks into view once, unless the person is busy with something else on the page.
function showFirst() {
  const box = $("results").getBoundingClientRect(), active = document.activeElement;
  if (box.top < innerHeight * 0.75 || (active && active !== document.body && !$("find").contains(active) && active !== $("libSearch"))) return;
  $("results").scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "start" });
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
  stopListening();
  findJob.stop?.();
  status("Cancelling…");
});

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
function renderResults(state, onlyGroup = null, from = 0) {
  // An early list is still filling in: only what ends up in the finished list counts as "already shown".
  if (!state.early) rememberList(state, "discover", state.groups.flatMap((g) => shownOf(g).map((x) => x.s)));
  const ol = $("resultList");
  const existing = onlyGroup && Array.from(ol.children).find(el => el.dataset.key === onlyGroup.key);
  if (!existing && !from) ol.textContent = "";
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
    if ((existing && g !== onlyGroup) || gi < from) return;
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
// (Scrolling down to a list that's still filling in is just reading, so it can keep improving.)
function touchResults(e) { const st = lastSearch?.state; if (st && !$("results").classList.contains("hidden") && !(st.early && /wheel|touchmove/.test(e?.type))) st.touched = true; }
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
/* ---------- the player: 30-second previews, no ads ---------- */
// Apple's previews are cut around the chorus, so they nearly always have vocals; Deezer's are often a
// stretch of the intro. So the player uses Apple's preview of a song whenever Apple has it.
const P = { queue: [], i: -1, el: null, seq: 0, dragging: false, playing: false, mode: null, unlocked: false };
try { localStorage.removeItem("crate.yt"); } catch {} // left over from the old YouTube player
const fmtTime = (t) => !isFinite(t) || t < 0 ? "0:00" : `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
function audioEl() {
  if (!P.el) {
    const a = new Audio(); a.preload = "auto";
    a.onplay = () => { if (P.mode) { P.playing = true; paintButtons(); } };
    a.onpause = () => { P.playing = false; paintButtons(); };
    a.onended = () => { P.playing = false; paintButtons(); };
    P.el = a;
  }
  return P.el;
}
// Phones only let a page make sound right after a tap, so the one shared player is woken up during the tap
// itself; after that it can switch songs freely (skip, next song, play in order).
const SILENT = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";
function unlockAudio() {
  if (P.unlocked) return;
  P.unlocked = true;
  const a = audioEl();
  if (!a.src) { a.muted = true; a.src = SILENT; a.play().then(() => { a.pause(); a.muted = false; }).catch(() => { a.muted = false; }); }
}
async function applePreview(s) {
  if (String(s.id).startsWith("am:")) return s.previewUrl;
  if (s.applePreview !== undefined) return s.applePreview;
  const hit = (await appleMatches(s)).find((x) => x.previewUrl);
  s.applePreview = hit ? hit.previewUrl : "";
  const cur = songs.get(s.id); if (cur) cur.applePreview = s.applePreview;
  return s.applePreview;
}
function songButtons() { return [...document.querySelectorAll("button.play")]; }
function paintButtons() {
  const cur = P.queue[P.i];
  if ($("upNext").open) markCurrent();
  for (const b of songButtons()) {
    const on = cur && b.dataset.song === cur.id;
    b.textContent = on && P.playing ? "❚❚" : "▶";
    b.classList.toggle("on", !!on);
    b.setAttribute("aria-label", (on && P.playing ? "Pause " : "Play ") + b._song.title);
  }
  $("pPlay").textContent = P.playing ? "❚❚" : "▶";
  $("pPlay").setAttribute("aria-label", P.playing ? "Pause" : "Play");
  $("pPrev").disabled = P.i <= 0 && P.pos() < 3;
  $("pNext").disabled = P.i >= P.queue.length - 1;
}
P.pos = () => (P.mode && P.el ? P.el.currentTime || 0 : 0);
P.dur = () => (P.mode && P.el ? P.el.duration || 0 : 0);
setInterval(() => {
  if (!P.mode || P.dragging || document.hidden) return;
  const d = P.dur(), t = P.pos();
  $("pCur").textContent = fmtTime(t); $("pDur").textContent = fmtTime(d);
  $("pSeek").value = d ? String(Math.round((t / d) * 1000)) : "0";
}, 250);
function stopAll() {
  P.mode = null;
  if (P.el) { P.el.onerror = null; P.el.pause(); }
  P.playing = false;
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
// Play the song at place i in the list on screen.
async function playAt(i) {
  stopAll();
  const s = P.queue[i]; if (!s) return;
  P.i = i;
  const seq = ++P.seq;
  showBar(s); $("pSrc").textContent = "Loading the preview…"; paintButtons();
  let first = null;
  try { first = s.source === "audius" ? s.previewUrl : await applePreview(s); } catch {}
  if (seq !== P.seq) return;
  playPreview(s, seq, first);
  const next = P.queue[i + 1]; if (next && next.source !== "audius") applePreview(next).catch(() => {}); // get the next one ready
}
function playPreview(s, seq, first) {
  P.mode = "audio";
  const a = audioEl();
  const urls = [...new Set([first, s.previewUrl].filter(Boolean))];
  let k = 0, refreshed = false;
  const next = async () => {
    if (seq !== P.seq) return;
    let u = urls[k++];
    // Deezer's preview links expire: ask for a fresh one once.
    if (!u && !refreshed) { refreshed = true; u = await freshPreview(s); if (seq !== P.seq) return; if (urls.includes(u)) u = null; }
    if (!u) { $("pSrc").textContent = "This song's preview isn't available. Use the links to open it."; P.playing = false; paintButtons(); return; }
    a.onerror = () => next(); // this copy wouldn't load: try the next one
    if (s.source === "audius") $("pSrc").textContent = "Audius stream";
    a.src = u;
    a.play().catch((e) => { if (e.name === "NotAllowedError" && seq === P.seq) $("pSrc").textContent = "30-second preview · press ▶ to play"; });
  };
  $("pSrc").textContent = "30-second preview";
  next();
}
function pauseResume() {
  if (!P.mode || !P.el) return;
  if (P.el.ended && P.origin && !document.hidden && !P.el.muted && P.el.volume > 0) learnFrom(P.queue[P.i],0.18,P.origin);
  if (P.playing) P.el.pause(); else P.el.play().catch(() => {});
}
function step(d) {
  const j = P.i + d;
  if (j < 0 || j >= P.queue.length) { P.playing = false; paintButtons(); return; }
  playAt(j);
}
function playButton(song) {
  const b = document.createElement("button"); b.className = "play"; b.textContent = "▶"; b.setAttribute("aria-label", `Play ${song.title}`);
  b._song = song; b.dataset.song = song.id;
  b.addEventListener("click", () => togglePlay(song, b));
  return b;
}
$("playAll").addEventListener("click", () => {
  const first = $("resultList").querySelector("button.play");
  if (first) togglePlay(first._song, first);
});
function togglePlay(song, btn) {
  unlockAudio();
  P.playlistOrigin = !!btn.closest("#plResults");
  const cur = P.queue[P.i];
  if (cur && cur.id === song.id && P.mode) {
    P.origin = btn;
    return pauseResume();
  }
  // The queue is every song in the list this button sits in, in order, so ⏭ moves through the results.
  const list = btn.closest("[data-queue]");
  const root = list || btn.closest("#results, #plResults") || document;
  P.queue = [...root.querySelectorAll("button.play")].filter((b) => b.closest("[data-queue]") === list).map((b) => b._song).filter(Boolean);
  const i = P.queue.findIndex((x) => x.id === song.id);
  P.origin = btn;
  playAt(i < 0 ? 0 : i);
}
$("pPlay").addEventListener("click", () => { unlockAudio(); if (P.mode) pauseResume(); else if (P.queue[P.i]) playAt(P.i); });
$("pNext").addEventListener("click", () => step(1));
$("pPrev").addEventListener("click", () => { if (P.pos() > 3 && P.el) P.el.currentTime = 0; else step(-1); });
$("pClose").addEventListener("click", () => { P.seq++; stopAll(); paintButtons(); $("player").classList.add("hidden"); document.body.classList.remove("hasplayer"); });
const seekEl = $("pSeek");
seekEl.addEventListener("input", () => { P.dragging = true; $("pCur").textContent = fmtTime((seekEl.value / 1000) * P.dur()); });
seekEl.addEventListener("change", () => {
  const t = (seekEl.value / 1000) * P.dur();
  if (P.mode && P.el) P.el.currentTime = t;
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

/* ---------- playlist section: bring in a whole playlist, get songs that would fit on it ---------- */
const PL_SHOW = 20; // every song on the playlist is listened to; no sampling
let plBusy = false, plJob = null, plTab = "link", plState = null;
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
$("plLink").addEventListener("input", () => { $("plFound").textContent = ""; if (spotifyIds($("plLink").value).length) { $("plPaste").value = $("plLink").value; document.querySelector('[data-pltab="paste"]').click(); pasteInfo(); } });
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
    const endpoint = document.querySelector('meta[name="crate-playlist-api"]')?.content || SPOTIFY_HELPER + "/";
    const r = await fetch(`${endpoint}?url=${encodeURIComponent(link)}`, { signal: AbortSignal.timeout(22000) });
    const j = await r.json();
    if (!r.ok || !Array.isArray(j.tracks)) throw new Error(j.error || "The playlist service didn’t return a track list.");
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
  const known = it.title && it.artist ? songByKey(it) : null;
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
      check(job);
      if (!am.tracks.length) throw new Error("That Apple Music playlist looks empty, or it isn't shared publicly. In Apple Music: ⋯ › Share Playlist › Copy Link.");
      $("plFound").textContent = `${am.name} · ${am.tracks.length} tracks found`;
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
  // Every song is heard, several in the works at once so the AI never waits on a download. In a long playlist
  // one clip each is plenty: it's the whole list together that sets the sound.
  const slots = new Array(work.length), resolvedKeys = [], brief = work.length > 25;
  let n = 0, next = 0;
  await Promise.all(Array.from({ length: phoneMode ? 1 : 5 }, async () => {
    while (next < work.length) {
      check(job);
      const i = next++, it = work[i];
      let c = null;
      try { c = it.track ? fromDeezer(it.track) : await resolveTrack(it); } catch (e) { if (isCancel(e)) throw e; }
      check(job);
      const label = it.track ? `${it.track.title} by ${it.track.artist?.name}` : it.sp ? `"${(await spotifyInfo(it.sp))?.title || "a Spotify song"}"` : it.title ? `${it.title} by ${it.artist || "?"}` : it.q;
      if (c && it.sp) resolvedKeys.push(songKey(c));
      try {
        const existing = c && (songs.get(c.id) || songByKey(c));
        if (existing) {
          if (existing.discovered) await saveSong({ ...existing, discovered: false });
          slots[i] = { id: existing.id };
        } else slots[i] = c && await listenTo(c, job, { discovered: false, playlist: name }, phoneMode ? null : prepareAudio(c, brief).catch(() => null)) ? { id: c.id } : { missed: label };
      } catch (e) { if (isCancel(e)) throw e; slots[i] = { missed: label }; }
      n++;
      plStatus(`Listening to your playlist (${n} of ${work.length})${c ? `: ${c.title} by ${c.artist}` : ""}…`);
    }
  }));
  const ids = [...new Set(slots.flatMap((x) => x.id ? [x.id] : []))], missed = slots.flatMap((x) => x.missed ? [x.missed] : []);
  updateStat();
  if (ids.length < 3) throw new Error(`Matched ${ids.length} of ${total} tracks. Add at least three distinct songs with available audio.${missed.length ? " Unavailable tracks include " + missed.slice(0, 4).join(", ") + "." : ""}`);
  const allKeys = direct ? direct.map((t) => songKey(fromDeezer(t))) : items.filter((it) => it.title).map((it) => songKey({ title: it.title, artist: it.artist || "" }));
  const allQs = direct ? [] : items.filter((it) => it.q).map((it) => norm(it.q));
  allKeys.push(...resolvedKeys);
  playlist = { name, ids, missed, total, source, key: plInputKey(), allKeys, allQs };
  savePlaylist();
  refreshSessions().catch(sessionError);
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
  for (const s of list) { const a = artistHead(s.artist); counts.set(a, (counts.get(a) || 0) + 1); }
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
  const mood = strongest(p, "mood", 3), vox = strongest(p, "vocals", 2), inst = strongest(p, "instruments", 3), prod = strongest(p, "production", 2), energy = strongest(p, "energy", 1);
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
  if (onPlaylist) why.textContent = `Fits next to ${listWords(near2.map((s) => `"${s.title}" by ${artistHead(s.artist)}`))}.`;
  else {
    const theirs = new Set((mbCache[x.g.key]?.tags || []).map(([tg]) => tg));
    const shared = nameTags((state.desc?.tags || []).filter(([tg]) => theirs.has(tg)), 2);
    why.textContent = `Fits next to ${listWords(near2.map((s) => `"${s.title}"`))}${x.g.producer ? ` · same producer as your playlist (${x.g.producer})` : ""}${x.g.listeners?.strength >= 0.15 ? ` · played by fans of ${x.g.listeners.seed}` : ""}${shared.length ? ` · also tagged ${listWords(shared)}` : ""}${x.g.genre != null && x.g.genre < 0.1 && !shared.length ? " · different style, similar sound" : ""}.`;
  }
  if (x.adjustment > 0.06) why.textContent += " Your feedback on similar searches helped this pick.";
  txt.append(t, a, why, linkRow(searchLinks(x.s), "links small"), artistButton(key, artistHead(x.s.artist)));
  li.append(num, art, txt, thumbs(x.s), playButton(x.s));
  return li;
}
// Keep the history index small. IndexedDB preserves vectors, Maps and Sets.
const sessionDB = new Promise((resolve, reject) => {
  const req = indexedDB.open("crate-playlists", 1);
  req.onupgradeneeded = () => {
    req.result.createObjectStore("lists");
    req.result.createObjectStore("index");
  };
  req.onerror = () => reject(req.error);
  req.onsuccess = () => resolve(req.result);
});
async function sessionData(mode, action) {
  const db = await sessionDB;
  return new Promise((resolve, reject) => {
    const t = db.transaction(["lists", "index"], mode);
    t.onabort = () => reject(t.error);
    let result;
    try { result = action(t.objectStore("lists"), t.objectStore("index")); }
    catch (e) { t.abort(); reject(e); return; }
    t.oncomplete = () => resolve(result?.result);
  });
}
function sessionError() {
  $("sessionWarning").textContent = "Playlist history is unavailable. Check this browser’s storage.";
}
const playlistKey = pl => JSON.stringify([pl.name, pl.ids]);
async function refreshSessions() {
  const entries = await sessionData("readonly", (_, index) => index.getAll());
  entries.sort((a,b) => b.created - a.created);
  $("lastPlaylist").classList.toggle("hidden", !playlist && !entries.length);
  if (!playlist && !entries.length) return;
  const key = playlist ? playlistKey(playlist) : entries[0].key;
  const latest = entries.find(e => e.key === key);
  $("sessionName").textContent = playlist?.name || latest.name;
  $("resumeList").classList.toggle("hidden", !latest);
  $("freshList").textContent = latest ? "Start fresh" : "Generate recommendations";
  $("sessionHint").textContent = latest
    ? "Start fresh uses the original playlist and keeps your ratings and history."
    : "No recommendations saved for this playlist in this browser yet. Generate a list to enable Resume session. Your likes and dislikes still count.";
  $("resumeList").onclick = () => latest && restoreList(latest.id);
  $("freshList").disabled = !playlist;
  $("listHistory").classList.toggle("hidden", !entries.length);
  const box = $("savedLists");
  box.replaceChildren();
  for (const entry of entries) {
    const b = document.createElement("button");
    const title = document.createElement("strong");
    const info = document.createElement("span");
    title.textContent = entry.name + " · " + entry.label;
    info.textContent = new Date(entry.created).toLocaleString() + " · " + entry.count + " songs";
    b.append(title, info);
    b.onclick = () => restoreList(entry.id);
    box.append(b);
  }
}
function resetPlaylistExtras(draft = "") {
  $("fbTextP").value = draft;
  $("fbChecksP").replaceChildren();
  $("fbP").classList.remove("skipped");
  $("fbMsgP").textContent = "";
  $("flowP").classList.add("hidden");
  $("flowP").replaceChildren();
  extraLiked.playlist.clear();
}
function beginList(state, label) {
  state.session = { id: crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-"), created: Date.now(), label,
    key: playlistKey(state.original), name: state.original.name };
  resetPlaylistExtras();
}
async function saveList(state, count) {
  // Keep alternate artists for slider changes without duplicating library audio vectors.
  const { scorer, render, batch, shownSongs, pool, ...snapshot } = state;
  snapshot.scale = scorer?.scale;
  const visible = new Set(state.groups.map(g => g.key));
  snapshot.alternates = (pool || []).filter(g => !visible.has(g.key)).map(g => ({
    ...g, songs: g.songs.map(({s, ...match}) => ({ ...match, songId:s.id }))
  }));
  const entry = { ...state.session, count };
  await sessionData("readwrite", (lists, index) => {
    lists.put(snapshot, entry.id);
    index.put(entry, entry.id);
  });
  await refreshSessions();
}
function saveDraft() {
  if (!plState?.session) return;
  try { localStorage.setItem("crate.draft." + plState.session.id, $("fbTextP").value); }
  catch { sessionError(); }
}
$("fbTextP").addEventListener("input", saveDraft);
async function restoreList(id) {
  if (plBusy || fbBusy || finding) return plStatus("Finish or cancel the current search first.", true);
  plBusy = true;
  try {
    const state = await sessionData("readonly", lists => lists.get(id));
    if (!state) return plStatus("This list is no longer available.", true);
    state.render = renderPlaylistResults;
    state.batch = {}; // Viewing a list again doesn't extend its repeat cooldown.
    const alternates = state.alternates.map(g => ({
      ...g, songs: g.songs.map(x => ({...x, s:songs.get(x.songId)})).filter(x => x.s)
    }));
    state.pool = [...state.groups, ...alternates.filter(g => g.songs.length)];
    delete state.alternates;
    // Re-ranking only needs the original score scale. New searches rebuild the scorer.
    state.scorer = {scale:state.scale};
    playlist = state.original;
    savePlaylist();
    plState = state;
    resetPlaylistExtras(localStorage.getItem("crate.draft." + id) || "");
    $("plFound").textContent = "";
    renderPlaylistSummary(playlist, state.d);
    renderPlaylistResults(state, true);
    $("listHistory").open = false;
    plStatus("Restored " + playlist.name + " from " + new Date(state.session.created).toLocaleString());
    $("plResults").scrollIntoView({block:"start"});
    await refreshSessions();
  } catch { sessionError(); }
  finally { plBusy = false; }
}
$("freshList").onclick = () => runPlaylist(false, playlist);
async function resetClearedSessions() {
  playlist = plState = null;
  savePlaylist();
  for (const k of Object.keys(localStorage)) if (k.startsWith("crate.draft.")) localStorage.removeItem(k);
  for (const id of ["lastPlaylist","plSummary","plResults"]) $(id).classList.add("hidden");
  delete $("plResults").dataset.filled;
  resetPlaylistExtras();
  await refreshSessions();
}

function renderPlaylistResults(state, restoring = false) {
  const ol = $("plList"); ol.textContent = "";
  const sec = $("plResults"); sec.dataset.filled = "1"; sec.classList.toggle("hidden", !inView("playlist"));
  const items = playlistSongs(state);
  state.shownSongs = items;
  items.forEach((x, i) => ol.append(plRow(x, i, state, false)));
  const same = state.same || [];
  if (!restoring && state.session && items.length + same.length) saveList(state, items.length + same.length).catch(sessionError);
  rememberList(state, "playlist", [...items, ...same].map(x => x.s));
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
    await listenToAll(list, job, { discovered: false }, (r) => onPlaylist(r) || !!songByKey(r));
  }
  updateStat();
  const seen = new Set();
  const pool = [...songs.values()].filter((s) => keys.has(primaryArtist(s.artist)) && !blocked(s) && !state.recent.tracks.has(recording(s)) && !state.exclude.has(s.id) && !onPlaylist(s))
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
  const prodSeeds = state.d.topArtists.slice(0, 5).map(([a]) => state.d.list.find((s) => artistHead(s.artist) === a)).filter(Boolean);
  const vecs = await getTraitVecs();
  const weights = descWeights(state.d.profile, state.d.tags.length > 0);
  let links = null, listeners = null;
  const scout = makeScout(job, { lvl, seedKeys: state.seedKeys, limit: phoneMode ? 18 : 44,
    onHeard: (n) => plStatus(`Listening to artists who fit this playlist (${n} heard)…`) });
  plStatus("Finding artists who fit this playlist…");
  await scout.run(Promise.allSettled([
    discoverFrom(scout, top, lvl),
    discoverByProducers(scout, prodSeeds).then((x) => { links = x.links; }),
    discoverByListeners(scout, state.d.topArtists.slice(0, 5).map(([a]) => a)).then((x) => { listeners = x; }),
    discoverByDescription(scout, state.d.profile, state.d.tags),
  ]));
  check(job);
  state.desc = { vecs, weights: withTaste(weights), textEmb: describedVector(weights, state.d.tags, [], vecs), tags: state.d.tags, year: null, many: true, producers: links, listeners, votes: scout.votes(), tune: activeTune() };
  plStatus("Choosing the best fits…");
  const r = await pickArtists(state.target, state.exclude, state.seedKeys, lvl, state.desc, state.skip, PL_SHOW, state.targets, job);
  Object.assign(state, { groups: r.groups, scorer: r.scorer, pool: r.pool });
  state.recent = r.recent;
}

async function runPlaylist(more, original = null) {
  if (plBusy) return;
  if (finding) return plStatus("A song search is running in Discover. Wait for it to finish (or cancel it) first.", true);
  const job = (plJob = { cancelled: false });
  if (!more) $("plFound").textContent = "";
  plBusy = true; statusTarget = "plStatus";
  startProgress("plStatus", more ? "newlist" : "playlist");
  plStatus(more ? "Finding 20 different songs…" : "Getting started…");
  $("plCancel").classList.remove("hidden"); $("plFind").disabled = true; $("plMore").disabled = true;
  try {
    if (!more && !original && plTab === "link" && !(playlist && playlist.key === plInputKey())) checkPlaylistLink($("plLink").value);
    if (more) {
      const st = plState;
      st.groups.forEach((g) => st.skip.add(g.key));
      const r = await pickArtists(st.target, st.exclude, st.seedKeys, st.lvl, st.desc, st.skip, PL_SHOW, st.targets, job);
      if (!r.groups.length) throw new Error("You've seen every artist Crate has found for this playlist. Press Find again to go looking for more.");
      Object.assign(st, { groups: r.groups, scorer: r.scorer, pool: r.pool });
      Object.assign(st, {recent:r.recent, batch:null, same:[]});
    } else {
      // Reuse a playlist Crate already listened to, but only if it heard all of it (older versions stopped at 50 songs).
      let pl = playlist && playlist.key === plInputKey() && playlist.ids.every((id) => songs.has(id)) && playlist.ids.length + (playlist.missed?.length || 0) >= (playlist.total || 0) ? playlist : null;
      if (original) {
        if (!original.ids.every(id => songs.has(id))) throw new Error("Import this playlist again to recover missing songs.");
        pl = original;
      }
      if (!pl) pl = await loadPlaylist(job);
      check(job);
      const d = await describePlaylist(pl, job);
      check(job);
      renderPlaylistSummary(pl, d);
      const targets = d.list.map((s) => s.emb);
      const next = {
        original:pl, d, ids: d.list.map((s) => s.id), targets, target: average(targets), lvl: levelNow(),
        exclude: new Set(d.list.map((s) => s.id)), seedKeys: new Set(d.list.map((s) => primaryArtist(s.artist))), skip: new Set(),
        render: renderPlaylistResults,
      };
      await findForPlaylist(next, job);
      check(job);
      plState = next;
    }
    check(job);
    beginList(plState, more ? "More picks" : original ? "Fresh start" : "First picks");
    renderPlaylistResults(plState);
    job.shown = true;
    if (!more) { await sameArtistPicks(plState, job); renderPlaylistResults(plState); }
    await deepen(plState, job, 4);
    renderPlaylistResults(plState);
    const nSame = (plState.same || []).length;
    if (!nSame && !plState.shownSongs.length) throw new Error("No fresh matches. Add artists in Library or clear recent lists under Recommendation history.");
    plStatus(`${plState.shownSongs.length} songs that would fit on "${playlist.name}" from artists who aren't on it yet${plState.lvl.max !== Infinity ? ` (${plState.lvl.label.toLowerCase()})` : ""}${nSame ? `, plus ${nSame} more from artists already on it` : ""}.`);
  } catch (e) {
    if (isCancel(e) || job.cancelled) plStatus(job.shown ? "Stopped. Showing what Crate found so far." : "Cancelled.");
    else plStatus(e.message, true);
  } finally {
    if (plJob === job) { plJob = null; plBusy = false; statusTarget = "findStatus"; $("plCancel").classList.add("hidden"); $("plFind").disabled = false; $("plMore").disabled = false; endProgress(job.shown && !job.cancelled); }
  }
}
$("plFind").addEventListener("click", () => runPlaylist(false));
$("plMore").addEventListener("click", () => { if (plState?.groups) runPlaylist(true); });
$("plCancel").addEventListener("click", () => { if (!plBusy || !plJob) return; plJob.cancelled = true; stopListening(); plStatus("Cancelling…"); });
$("plCopy").addEventListener("click", async () => {
  const items = [...(plState?.shownSongs || []), ...(plState?.same || [])];
  const text = items.map((x) => `${x.s.title} - ${x.s.artist}`).join("\n");
  try { await navigator.clipboard.writeText(text); $("plCopy").textContent = "Copied!"; }
  catch { const ta = document.createElement("textarea"); ta.value = text; document.body.append(ta); ta.select(); document.execCommand("copy"); ta.remove(); $("plCopy").textContent = "Copied!"; }
  setTimeout(() => ($("plCopy").textContent = "Copy list"), 1800);
});
refreshSessions().catch(sessionError);
if (!lite) try { const v = localStorage.getItem("crate.view"); if (v === "playlist" || v === "radar" || v === "library") document.querySelector(`[data-view="${v}"]`).click(); } catch {}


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
    running.cancelled = true; stopListening(); running.stop?.();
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
      const scout = makeScout(job, { lvl, seedKeys: st.seedKeys, limit: phoneMode ? 8 : 18, onHeard: (n) => say(`Listening to more artists in that direction (${n} heard)…`) });
      let more = null;
      await scout.run(Promise.allSettled([discoverFrom(scout, dirArtists, lvl), discoverByListeners(scout, dirArtists).then((x) => { more = x; })]));
      check(job);
      if (more && liked.length) desc.listeners = new Map([...(desc.listeners || []), ...more]);
      desc.votes = new Map([...(desc.votes || []), ...scout.votes()]);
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

/* ---------- start ---------- */
if (lite) {
  document.querySelectorAll(".views, .tabs, #help, #buildBlend, #recentVibes, #breakdowns, .settings, .hero .artwork").forEach(el => el.classList.add("hidden"));
  $("buildBlend").closest("label").classList.add("hidden");
  $("find").querySelector(".findLabel").textContent = "Find related artists";
  document.querySelector(".hero .copy p").textContent = "Light mode uses related artists and song previews without loading AI models.";
  $("mobileInfo").replaceChildren(interrupted ? "Audio analysis was interrupted. " : "Light mode · ");
  const a = document.createElement("a"); a.href = "./"; a.textContent = "Open full Crate";
  $("mobileInfo").append(a);
} else if (phoneMode) {
  $("mobileInfo").replaceChildren("Full matching · One model at a time. ");
  const a = document.createElement("a"); a.href = "?lite=1"; a.textContent = "Use light mode";
  $("mobileInfo").append(a);
  $("desc").placeholder = "Try dreamy vocals, piano, jazz or heavy bass";
}
(async () => {
  if (lite) return;
  dbh = await openDB();
  await loadAll();
  carryForward();
  // Restore pre-upgrade dislikes across services when their metadata is available.
  taste.hidden ||= [];
  for (const id of taste.passes) {
    const s = songs.get(id);
    if (s && !taste.hidden.some(t => t.key === recording(s))) {
      taste.hidden.push({id, title:s.title, artist:s.artist, key:recording(s)});
    }
  }
  if (!songs.size) {
    // A library.json placed next to the page gives every visitor a ready-made library.
    try {
      const res = await fetch("library.json", { cache: "no-cache" });
      if (res.ok) await importData(await res.json());
    } catch {}
  }
  updateStat();
  renderTaste();
  refreshHistoryControls();

})();

$("toLibrary").onclick = () => {
  document.querySelector("[data-view=library]").click();
  $("artists").focus();
};
document.addEventListener("error", e => {
  const image = e.target;
  if (image instanceof HTMLImageElement && image.isConnected && !image.src.endsWith("/fallback.svg")) {
    image.src = "fallback.svg";
  }
}, true);
// Keep repeated suggestions local for one minute. Empty responses can be retried.
const recentQueries = new Map();
async function cachedSuggestions(raw, partial) {
  const key = raw.toLowerCase();
  const hit = recentQueries.get(key);
  if (hit && Date.now() - hit.time < 60000) return hit.items;
  const items = await searchSongs(raw, 8, partial);
  if (items.length) {
    recentQueries.set(key, { time: Date.now(), items });
    if (recentQueries.size > 32) recentQueries.delete(recentQueries.keys().next().value);
  }
  return items;
}

new MutationObserver(() => {
  const open = !$("suggest").classList.contains("hidden");
  $("libSearch").setAttribute("aria-expanded", String(open));
  if (!open) $("libSearch").removeAttribute("aria-activedescendant");
}).observe($("suggest"), { attributes: true, attributeFilter: ["class"] });

$("help").onclick = () => $("guide").showModal();
document.querySelector(".brand").onclick = e => {
  e.preventDefault();
  document.querySelector("[data-view=search]").click();
  window.scrollTo(0, 0);
};
for (const group of document.querySelectorAll('[role="tablist"]')) {
  const tabs = [...group.querySelectorAll('[role="tab"]')];
  group.addEventListener("keydown", e => {
    const i = tabs.indexOf(e.target);
    if (i < 0) return;
    const n = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (n == null) return;
    e.preventDefault();
    const next = tabs[(n + tabs.length) % tabs.length];
    next.focus(); next.click();
  });
}

$("volume").oninput = e => { audioEl().volume = Number(e.target.value); };
function markCurrent() {
  $("upNext").querySelectorAll("li button").forEach((b,i) => b.setAttribute("aria-current", String(i === P.i)));
}
$("queueBtn").onclick = () => {
  const list = $("upNext").querySelector("ol");
  list.replaceChildren();
  P.queue.forEach((song, i) => {
    const item = document.createElement("li");
    const b = document.createElement("button");
    b.textContent = song.title + " — " + song.artist;
    b.onclick = () => { $("upNext").close(); unlockAudio(); playAt(i); };
    item.append(b); list.append(item);
  });
  markCurrent();
  $("upNext").showModal();
};
new ResizeObserver(() => {
  document.documentElement.style.setProperty("--playerH", $("player").offsetHeight + "px");
}).observe($("player"));

// Decorative icons are local so navigation never depends on an icon service.
const icons = {
  '.axis label[for^="under"]': "M3 6l9-4 9 4-9 4zM3 11l9 4 9-4M3 16l9 4 9-4",
  '.axis label[for$="-energy"]': "M14 2L4 14h7l-1 8 10-12h-7z",
  '.axis label[for$="-mood"]': "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1",
  '.axis label[for$="-polish"]': "M3 10v4m4-8v12m5-15v18m5-15v12m4-8v4",
  '.axis label[for$="-era"]': "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 6v6l4 2",
  "[data-view=search]": "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M16 8l-2.5 5.5L8 16l2.5-5.5Z",
  "[data-view=playlist]": "M3 5h14M3 10h10M3 15h6M19 18V9l3 1M19 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  "[data-view=library]": "M4 4v16M9 4v16M14 5l5 15",
  "[data-view=radar]": "M9 9a4 4 0 0 0 0 6m6-6a4 4 0 0 1 0 6M6 5a9 9 0 0 0 0 14M18 5a9 9 0 0 1 0 14M12 12h.1",
  "#help": "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M9 9a3 3 0 1 1 4.5 2.6Q12 12.3 12 14M12 17h.1",
  "[data-tab=lib]": "M9 17V5l11-2v12M9 17a3 3 0 1 1-6 0 3 3 0 0 1 6 0M20 15a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  "[data-tab=file]": "M4 15v5h16v-5M12 15V3m-5 5 5-5 5 5",
  "[data-tab=text]": "M4 5h16M4 10h12M4 15h16M4 20h8",
  ".searchfield": "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6",
  ".settings summary": "M3 7h4m4 0h10M3 17h10m4 0h4M11 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M17 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  "#find,#plFind": "M2 10v4M6 6v12M10 3v18M14 8v8M18 5v14M22 10v4"
};
const field = document.createElement("div");
field.className = "searchfield";
$("libSearch").before(field);
field.append($("libSearch"));
for (const [selector,path] of Object.entries(icons)) {
  for (const target of document.querySelectorAll(selector)) {
    target.insertAdjacentHTML("afterbegin", `<svg class="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`);
  }
}

let collectionLimit = 20;
function renderCollection() {
  const query = $("filterLibrary").value.trim().toLowerCase();
  const filtered = [...songs.values()].filter(s => `${s.title} ${s.artist}`.toLowerCase().includes(query));
  const list = $("savedList");
  list.replaceChildren();
  for (const [i,s] of filtered.slice(0, collectionLimit).entries()) {
    const row = miniRow(s, i, s.artist);
    if (!s.previewUrl && !s.applePreview) row.querySelector(".play").remove();
    row.querySelector(".thumbs").remove();
    list.append(row);
  }
  if (!filtered.length) list.textContent = songs.size ? "No matching songs." : "Add an artist or upload music to start your library.";
  $("showSaved").hidden = filtered.length <= collectionLimit;
  paintButtons();
}
$("collection").ontoggle = () => { if ($("collection").open) renderCollection(); };
$("filterLibrary").oninput = () => { collectionLimit = 20; renderCollection(); };
$("showSaved").onclick = () => { collectionLimit += 20; renderCollection(); };
try { renderVibes(); } catch {}

/* ---------- installable app: service worker, install button, keep the downloaded models ---------- */
// Ask the browser not to clear Crate's saved models and library when space runs low.
// Only after the model has been downloaded once, so nobody is asked on their first visit.
function keepStorage() {
  try { navigator.storage?.persisted?.().then((on) => { if (!on) navigator.storage.persist?.(); }).catch(() => {}); } catch {}
}
if ("serviceWorker" in navigator && !navigator.webdriver && (location.protocol === "https:" || location.hostname === "localhost")) {
  window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
}
let installPrompt = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault(); installPrompt = e;
  $("installApp").classList.remove("hidden");
});
$("installApp").addEventListener("click", async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  try { await installPrompt.userChoice; } catch {}
  installPrompt = null; $("installApp").classList.add("hidden");
});
window.addEventListener("appinstalled", () => { installPrompt = null; $("installApp").classList.add("hidden"); keepStorage(); });

