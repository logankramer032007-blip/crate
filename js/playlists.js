// Bringing in a playlist and finding songs that fit it.
"use strict";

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
// Is this catalog song plausibly the one on the playlist? Allows remaster notes, extra artists and a name in another script.
function sameEnough(it, c) {
  const share = (a, b) => {
    const x = new Set(a.split(" ")), y = new Set(b.split(" "));
    return !!a && !!b && [...x].filter((w) => y.has(w)).length >= Math.min(x.size, y.size) / 2;
  };
  const bare = (t) => bareTitle(t) || norm(t), names = (n) => norm(n).replace(/\b(the|and|feat|ft)\b/g, " ").replace(/ +/g, " ").trim() || norm(n);
  const title = bare(it.title) === bare(c.title) || share(bare(it.title), bare(c.title));
  return title && (!it.artist || norm(it.artist) === norm(c.artist) || share(names(it.artist), names(c.artist)) ||
    (bare(it.title) === bare(c.title) && !latinKey(it.artist) !== !latinKey(c.artist)));
}
async function resolveTrack(it) {
  if (it.sp) return resolveSpotify(it.sp);
  const known = it.title && it.artist ? songByKey(it) : null;
  if (known) return known;
  const tries = it.title && it.artist ? [`artist:"${it.artist}" track:"${it.title}"`, `${it.title} ${it.artist}`] : [it.q || it.title];
  for (const q of tries) {
    try {
      const r = await jsonp(`https://api.deezer.com/search/track?q=${encodeURIComponent(q)}&limit=5&output=jsonp`);
      const list = (r.data || []).filter((t) => t.preview);
      const hit = (it.title && list.find((t) => songKey(fromDeezer(t)) === songKey(it))) || list.find((t) => !it.title || sameEnough(it, fromDeezer(t)));
      if (hit) return fromDeezer(hit);
    } catch {}
  }
  try {
    const r = await jsonp(`https://itunes.apple.com/search?entity=song&limit=3&term=${encodeURIComponent(it.q || `${it.title} ${it.artist}`)}`);
    const a = (r.results || []).find((x) => x.previewUrl && (!it.title || sameEnough(it, fromApple(x))));
    if (a) return fromApple(a);
  } catch {}
  return null;
}
const DEEZER_MAX = 400;
async function deezerPlaylist(url) {
  const id = (url.match(/playlist\/(\d+)/) || [])[1];
  if (!id) throw new Error("That doesn't look like a Deezer playlist link. It should look like deezer.com/playlist/1234567.");
  const info = await jsonp(`https://api.deezer.com/playlist/${id}?output=jsonp`);
  if (info.error) throw new Error("Deezer couldn't open that playlist. Make sure it's public.");
  const tracks = [];
  let more = false;
  for (let index = 0; index < DEEZER_MAX; index += 100) {
    const page = await jsonp(`https://api.deezer.com/playlist/${id}/tracks?limit=100&index=${index}&output=jsonp`);
    tracks.push(...(page.data || []));
    more = !!page.next;
    if (!more) break;
  }
  return { name: info.title || "Deezer playlist", tracks, more };
}

async function loadPlaylist(job) {
  let name = "Your playlist", items = [], direct = null, source = plTab, more = false;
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
      name = d.name; more = d.more; direct = d.tracks.filter((t) => t.preview);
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
      const existing = songs.get(c.id) || songByKey(c);
      if (existing) {
        if (existing.discovered) await saveSong({ ...existing, discovered: false });
        if (!ids.includes(existing.id)) ids.push(existing.id);
        continue;
      }
      if (await listenTo(c, job, { discovered: false, playlist: name })) ids.push(c.id);
      else missed.push(label);
    } catch (e) { if (isCancel(e)) throw e; missed.push(label); }
  }
  updateStat();
  if (ids.length < 3) throw new Error(`Matched ${ids.length} of ${total} tracks. Add at least three distinct songs with available audio.${missed.length ? " Unavailable tracks include " + missed.slice(0, 4).join(", ") + "." : ""}`);
  const allKeys = direct ? direct.map((t) => songKey(fromDeezer(t))) : items.filter((it) => it.title).map((it) => songKey({ title: it.title, artist: it.artist || "" }));
  const allQs = direct ? [] : items.filter((it) => it.q).map((it) => norm(it.q));
  allKeys.push(...resolvedKeys);
  playlist = { name, ids, missed, more, total, source, key: plInputKey(), allKeys, allQs };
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
    const info = await orCancel(mbArtist(a), job);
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
    ["Songs", (pl.missed.length ? `Listened to ${pl.ids.length} of the ${pl.ids.length + pl.missed.length} songs; couldn't find ${pl.missed.length} on Apple Music or Deezer.` : `Listened to all ${pl.ids.length} song${pl.ids.length === 1 ? "" : "s"}.`) + (pl.more ? ` This playlist is longer: Crate reads the first ${DEEZER_MAX} songs.` : "")],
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
  const [pr,lb] = await Promise.all([
    discoverByProducers(prodSeeds,job,lvl),
    discoverByListeners(state.d.topArtists.slice(0,5).map(([a]) => a),job,lvl),
    discoverFrom(top,job,lvl,6,1)
  ]);
  check(job);
  await discoverByDescription(state.d.profile, job, lvl, state.d.tags, null);
  check(job);
  const vecs = await getTraitVecs();
  const g = nameTags(state.d.tags, 3);
  const sentence = [g.join(", "), ...descWeights(state.d.profile, g.length > 0).filter((x) => x.z > 0).slice(0, 5).map((x) => ALL_TRAITS[x.i].p)].filter(Boolean).join(", ");
  let textEmb = null;
  try { plStatus("Matching songs against the playlist's description…"); textEmb = await textVector(sentence); } catch (e) { if (isCancel(e)) throw e; }
  check(job);
  state.desc = { vecs, weights: withTaste(descWeights(state.d.profile, state.d.tags.length > 0)), textEmb, tags: state.d.tags, year: null, many: true, producers: pr.links, listeners: lb, tune: activeTune() };
  const pick = () => pickArtists(state.target, state.exclude, state.seedKeys, lvl, state.desc, state.skip, PL_SHOW, state.targets, job);
  let r = await pick();
  check(job);
  if (r.groups.length) {
    const added = await snowball(r.groups, job, lvl);
    check(job);
    if (added) r = await pick();
  }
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
$("plCancel").addEventListener("click", () => { if (!plBusy || !plJob) return; plJob.cancelled = true; resetAudioWorker(); plStatus("Cancelling…"); });
$("plCopy").addEventListener("click", async () => {
  const items = [...(plState?.shownSongs || []), ...(plState?.same || [])];
  const text = items.map((x) => `${x.s.title} - ${x.s.artist}`).join("\n");
  try { await navigator.clipboard.writeText(text); $("plCopy").textContent = "Copied!"; }
  catch { const ta = document.createElement("textarea"); ta.value = text; document.body.append(ta); ta.select(); document.execCommand("copy"); ta.remove(); $("plCopy").textContent = "Copied!"; }
  setTimeout(() => ($("plCopy").textContent = "Copy list"), 1800);
});
refreshSessions().catch(sessionError);
if (!lite) try { const v = localStorage.getItem("crate.view"); if (v === "playlist" || v === "radar" || v === "library") document.querySelector(`[data-view="${v}"]`).click(); } catch {}
