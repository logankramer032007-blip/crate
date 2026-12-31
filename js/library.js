// Your saved songs: storing them in the browser, adding, importing and exporting.
"use strict";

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
  const key = songKey(c), hit = keyIndex.get(key) || null;
  // A title or artist made only of symbols has no key of its own. Then only the exact same names count.
  return hit && /^\||\|$/.test(key) && (hit.title !== c.title || hit.artist !== c.artist) ? null : hit;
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
  let added = 0, drops = 0, noDownloads = false;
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
        const have = songs.get(r.id);
        if (have) {
          // Crate found this one by itself earlier. Now it's one of yours.
          if (have.discovered) { await saveSong({ ...have, discovered: false }); updateStat(); }
          continue;
        }
        try {
          const res = await fetch(r.previewUrl);
          drops = 0;
          if (!res.ok) throw new Error(`preview unavailable (${res.status})`);
          const emb = await embedAudio(await res.arrayBuffer(), true);
          await saveSong({ ...r, emb });
          added++;
          updateStat();
        } catch (e) {
          if (stopFlag) break;
          const dropped = e instanceof TypeError;
          log(`  ${r.title}: ${dropped ? "couldn't download the preview" : e.message}`, true);
          if (dropped && ++drops === 3) {
            noDownloads = stopFlag = true;
            log("Three previews in a row couldn't be downloaded. Check your connection, or add your own music files below.", true);
          }
        }
      }
    }
  } finally {
    adding = false;
    $("addArtists").disabled = false; $("stopAdd").classList.add("hidden");
    log(stopFlag && !noDownloads ? `Stopped. Kept the ${added} song${added === 1 ? "" : "s"} already added.` : `Done. Added ${added} song${added === 1 ? "" : "s"}.`);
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
    const id = `file:${latinKey(base)}:${f.size}`;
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
