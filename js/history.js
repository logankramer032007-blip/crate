// Remembering what was already shown, and artists you blocked.
"use strict";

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
  // Saved with ratings and history, so built from the original keys (see latinKey).
  const key = latinKey(title.replace(/\(.*?\)|\[.*?\]/g, "")) + "|" + latinKey(artistHead(s.artist));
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
