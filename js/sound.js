// Hearing songs: the AI sound model, decoding audio and listening to previews.
"use strict";

/* ---------- the AI model, in a background worker ---------- */
let worker = null, nextId = 1;
const pending = new Map();
const fileProgress = new Map();
function getWorker() {
  if (lite) throw new Error("Open full Crate for audio analysis.");
  if (worker) return worker;
  worker = new Worker(phoneMode ? "worker.js?v=50&mobile=1" : "worker.js?v=50", { type: "module" });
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
    warm = ask("load").then(() => { $("modelBar").classList.add("hidden"); keepStorage(); }).catch(error => {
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
// Stop waiting as soon as the job is cancelled. The request itself may finish later and is still saved.
function orCancel(promise, job) {
  if (!job) return promise;
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => { if (job.cancelled) { clearInterval(timer); reject(new Cancelled()); } }, 100);
    promise.then(resolve, reject).finally(() => clearInterval(timer));
  });
}
function resetAudioWorker() {
  if (worker) { worker.terminate(); worker = null; }
  for (const p of pending.values()) p.reject(new Cancelled());
  pending.clear(); fileProgress.clear(); warm = null;
  $("modelBar").classList.add("hidden");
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
async function decodeToChunks(arrayBuffer) {
  const mono = await decodeMono(arrayBuffer);
  const n = mono.length;
  if (n <= CHUNK) return [mono];
  // Previews (~30 s): two clips from the middle. Full songs: three clips at 25/50/75%.
  const centers = n < SR * 40 ? [0.35, 0.65] : [0.25, 0.5, 0.75];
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
// One clip at a time through the audio AI, in the order asked, even when several searches steps run at once.
let embedQueue = Promise.resolve();
function embedChunks(chunks, catalog = false) {
  const run = embedQueue.then(async () => {
    return fingerprint("audio", chunks, async () => {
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
      selectEncoder("audio");
      await warmUp();
      return ask("audio", { chunks }, chunks.map(c => c.buffer));
    });
  });
  embedQueue = run.catch(() => {});
  return run;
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
  let res = s.previewUrl ? await fetch(s.previewUrl).catch(() => null) : null;
  if (!res || !res.ok) { const u = await freshPreview(s); res = u ? await fetch(u).catch(() => null) : null; }
  return res && res.ok ? res.arrayBuffer() : null;
}
// Listen to one song (download its preview, let the AI hear it) and add it to the library.
// Returns the saved song, or null when its preview can't be downloaded.
const listening = new Map(); // song id → the listen in progress
const mbWarm = new Set();
// Download a preview and cut it into the clips the AI hears. Done ahead of time while the AI is busy.
async function prepareAudio(r) {
  const buf = await fetchPreview(r);
  return buf ? decodeToChunks(buf) : null;
}
function listenTo(r, job, extra = {}, ready = null) {
  if (listening.has(r.id)) return listening.get(r.id);
  const analyze = async () => {
    check(job);
    const chunks = await (ready || prepareAudio(r));
    check(job);
    if (!chunks) return null;
    const emb = await embedChunks(chunks, r.source !== "file");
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
  const start = (i) => { if (!phoneMode && i < todo.length && !ready[i]) { ready[i] = prepareAudio(todo[i]).catch(() => null); } };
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
