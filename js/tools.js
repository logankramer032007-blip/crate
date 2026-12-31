// Small helpers and settings every other file uses.
"use strict";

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
// latinKey: saved ratings, history and file ids use it, so what it returns for a given text must never change.
// norm: the same, except that names with nothing in a-z or 0-9 (Japanese, Cyrillic, Arabic...) keep their own letters.
const norm = (s = "") => latinKey(s) || (s.normalize("NFKC").toLowerCase().match(/(?:(?![\0-\u036F]|\p{Script=Latin})[\p{L}\p{N}]\p{M}*)+/gu) || []).join(" "), latinKey = (s = "") => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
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
