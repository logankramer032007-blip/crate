// Starts Crate. Loaded last, after everything in js/.
"use strict";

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
  // Restore pre-upgrade dislikes across services when their metadata is available.
  taste.hidden ||= [];
  // Liked artists with no Latin letters used to share one empty key.
  if (taste.liked[""]) { taste.liked[primaryArtist(taste.liked[""])] ||= taste.liked[""]; delete taste.liked[""]; }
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
