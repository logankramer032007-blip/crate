// Playing 30-second previews.
"use strict";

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
  if (j < 0 || j >= P.queue.length) return; // nothing there: leave this song as it is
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
    navigator.mediaSession.setActionHandler("play", () => { if (!P.playing) pauseResume(); });
    navigator.mediaSession.setActionHandler("pause", () => { if (P.playing) pauseResume(); });
  } catch {}
}
