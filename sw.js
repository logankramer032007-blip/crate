// Crate's service worker: makes the site installable and lets it open offline.
// Crate's own files: network first, so a new version shows up right away; the saved copy is only for offline.
// The pinned AI library (Transformers.js and its ONNX runtime) never changes at a given version: cache first.
// The models themselves are already saved by Transformers.js in its own cache, so they aren't stored twice.
const SHELL = "crate-shell-v5", LIBS = "crate-libs-v1";
const CORE = ["./", "index.html", "app.js", "js/tools.js", "js/library.js", "js/sound.js", "js/catalog.js", "js/breakdowns.js", "js/taste.js", "js/history.js", "js/ranking.js", "js/finding.js", "js/search.js", "js/results.js", "js/player.js", "js/playlists.js", "js/extras.js", "js/crate2.js", "learning.js", "phone-traits.json", "dna.js", "design.css", "worker.js", "llm-worker.js", "fallback.svg", "sleeve.webp", "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png"];
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(CORE)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith("crate-") && k !== SHELL && k !== LIBS).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
const pinnedLib = (u) => u.hostname === "cdn.jsdelivr.net" && /\/npm\/(@huggingface\/transformers|onnxruntime-web)@\d/.test(u.pathname);
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const u = new URL(req.url);
  if (u.origin === location.origin) {
    if (u.pathname.endsWith("library.json")) return; // always live
    e.respondWith((async () => {
      const cache = await caches.open(SHELL);
      try {
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone());
        return res;
      } catch {
        return (await cache.match(req)) || (await cache.match(req, { ignoreSearch: true })) ||
          (req.mode === "navigate" ? await cache.match("index.html") : undefined) || Response.error();
      }
    })());
  } else if (pinnedLib(u)) {
    e.respondWith((async () => {
      const cache = await caches.open(LIBS);
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return res;
    })());
  }
});
