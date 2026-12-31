// Crate 2 trial: compare the usual list with one ordered only by sound. Off unless the address has ?crate2.
// It reads what the last search already heard. It never listens to, saves or remembers anything itself.
"use strict";

if (mode.has("crate2") && !lite) (() => {
  const box = document.createElement("div");
  box.id = "soundOnly"; box.className = "extra"; box.dataset.queue = "";
  const title = document.createElement("h3"); title.textContent = "Sound only (trial)";
  const about = document.createElement("p"); about.className = "hint";
  about.textContent = "The songs Crate has heard, in order of how close they sound, one per artist. Shared listeners, producers, genre tags, sliders and likes don't change the order. Songs you disliked, artists you hid or saw recently, and artists over your size limit are left out, as in your usual list. Which songs Crate heard in the first place still depends partly on related artists and shared listeners.";
  const button = document.createElement("button"); button.type = "button";
  button.setAttribute("aria-expanded", "false"); button.setAttribute("aria-controls", "soundOnlyList");
  const note = document.createElement("p"); note.className = "hint"; note.setAttribute("role", "status");
  const list = document.createElement("ol"); list.id = "soundOnlyList"; list.className = "pllist";
  const sound = document.createElement("p"); sound.className = "hint";
  const link = document.createElement("a"); link.href = "v2/ui/sound.html"; link.textContent = "Open sound search";
  sound.append(link, ", which compares songs from your own files by measured sound.");
  box.append(title, about, button, note, list, sound);
  $("resultList").after(box);

  let open = false, engine = null, run = 0, last = null;
  const label = () => { button.textContent = open ? "Hide sound-only order" : "Compare with sound only"; button.setAttribute("aria-expanded", String(open)); };
  label();

  // The usual list tops up with artists over the limit when too few fit, so allow whoever it already shows.
  const sizeAllowed = (key, state) => fitsLevel(key, state.lvl) || state.groups.some(g => g.key === key);
  function seedsOf(state) {
    const picks = state.seedIds.map(id => songs.get(id)).filter(Boolean);
    if (!picks.length) return [{ emb: state.target }];
    // A song you lean toward is in targets twice.
    return picks.map(s => ({ id: s.id, emb: s.emb, weight: state.targets?.filter(e => e === s.emb).length || 1 }));
  }
  async function draw() {
    const turn = ++run, state = lastSearch?.state;
    if (!open || !state) return;
    last = state;
    if (state.isText) { list.replaceChildren(); note.textContent = "Start from a song or a file to compare by sound."; return; }
    try {
      engine ||= import("../v2/integration/sound-only.mjs").catch(e => { engine = null; throw e; });
      const { soundOnly } = await engine;
      if (turn !== run || lastSearch?.state !== state) return;
      const mine = myArtists(), seen = new Set(), pool = [];
      for (const s of songs.values()) {
        const artistKey = primaryArtist(s.artist), key = recording(s);
        if (!artistKey || state.seedKeys.has(artistKey) || state.exclude.has(s.id) || blocked(s) || state.skip.has(artistKey) ||
          state.recent?.artists.has(artistKey) || state.recent?.tracks.has(key) || seen.has(key) || !sizeAllowed(artistKey, state)) continue;
        seen.add(key);
        pool.push({ id: s.id, emb: s.emb, artistKey });
      }
      const perSeed = state.blend === "each";
      const rows = soundOnly({ model: MODEL_ID, seeds: seedsOf(state), songs: pool, limit: DISCOVER_N, perSeed });
      const usual = new Map(state.groups.map((g, i) => [g.key, { place: i + 1, id: g.songs[0]?.s.id }]));
      list.replaceChildren(...rows.map((r, i) => {
        const s = songs.get(r.id), hit = usual.get(primaryArtist(s.artist));
        const who = s.artist + (mine.has(primaryArtist(s.artist)) ? " · You know them" : " · New to you");
        return miniRow(s, i, who, !hit ? "Not in your usual list." : hit.id === s.id ? `Number ${hit.place} in your usual list.` : `Your usual list has another song by them at number ${hit.place}.`);
      }));
      const added = rows.filter(r => !usual.has(primaryArtist(songs.get(r.id).artist))).length;
      note.textContent = rows.length ? `${rows.length} songs. ${added} by artists your usual list left out.${perSeed ? " Your songs take turns, so each gets its closest matches." : ""}` : "Nothing Crate has heard is close enough yet. Try another song.";
      paintButtons();
    } catch { if (turn === run) { list.replaceChildren(); note.textContent = "Couldn't load the comparison. Your usual list isn't affected."; } }
  }
  button.onclick = () => {
    open = !open; label();
    if (open) draw(); else { run++; list.replaceChildren(); note.textContent = ""; }
  };
  // The usual list redraws as Crate hears more. Follow it, but keep still once someone is using the results.
  let timer;
  new MutationObserver(() => {
    const state = lastSearch?.state;
    if (!open || (state === last && state?.touched && list.children.length)) return;
    clearTimeout(timer);
    timer = setTimeout(draw, 150);
  }).observe($("resultList"), { childList: true });
})();
