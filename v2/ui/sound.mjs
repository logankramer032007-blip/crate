// Sound search page. All measuring, storage and ranking belong to an engine passed in by the
// caller. The page itself loads ../integration/engine.mjs, which exports createEngine().
//
// ENGINE CONTRACT (sound-ui-v1)
// createEngine() returns the object below, directly or as a promise. Every method may be async.
//
// init() -> {persistent}
//   Opens the saved library. persistent is false when songs cannot outlive this visit.
// addFile(file, {permissions:{analyze,store,play}, title, artist, signal, onProgress, expectId})
//   -> {status:'added'|'existing', song}
//   permissions are own properties set to true only after the listener ticks the box. title and
//   artist (possibly '') come from the file name. onProgress takes 0..1. Aborting signal must
//   reject and save nothing. The same recording always gives the same id. When expectId is set and
//   the file has another id, reject with code 'mismatch' and save nothing.
// list() -> [Song]
//   Song: {id, title, artist, duration, sections:[{start,end,quality?}], permissions:{play},
//   measured:[...]} where measured holds any of 'tempo','harmony','dynamics' found in the song.
//   Section positions are the indexes used by search.
// search({id, section?, blend?, strategy?, settings}) -> Answer. Leaves out the starting song.
//   blend: [{id, weight}] is up to four other songs, weight 1 or 2 (counts more). The starting song
//   has weight 1. strategy is 'blend' (one combined sound, the default) or 'each' (closest to each
//   chosen song in turn). Without blend, or with an empty one, the search is for one song.
//   Results never include a chosen song. The page never sends section together with blend.
// refine(token, settings) -> Answer. Must reuse saved measurements and never decode audio.
//   Rejects with code 'stale' if the token is no longer usable. The page then searches again.
//   settings: {focus:'closest'|'rhythm'|'harmony'|'energy', closer:boolean,
//   differentArtists:boolean, limit:number}. Always the full set, not a change.
//   closer raises the minimum similarity. differentArtists leaves out the starting artist and
//   songs with no known artist, and gives each other artist one place.
//   Answer: {token, results:[Result], more:boolean, searched:number, notes:[text],
//   ratings:{[id]:1|-1}}. results are best first and searched counts songs compared.
//   Result: {id, title, artist, section?:{start,end}, explanation:{summary,similar,different,limits}}
//   section is the part of that song closest to the search. explanation is ranking's explain().
// rate({token, id, value, undo}) saves 1 (more like this), -1 (less) or 0 (no rating) for this
//   undo true puts back the rating that was just replaced, exactly as it was.
//   starting song, part and blend. The next refine or search applies it. -1 also leaves that song out.
// remove(id) deletes one song with its measurements and ratings.
// clear() deletes every song, measurement and rating, and cancels work in progress.
// exportLibrary() -> plain JSON data (no typed arrays). importLibrary(data) -> {added, existing, rejected}
//   validates before writing and leaves the library as it was if the data is unusable.
// subscribe(listener), optional: called after another tab changes the library or ratings.
// coverage() -> {songs, measured:{tempo,harmony,dynamics}} counts of songs.
//
// Errors carry a code from `messages` below. Raw error text is never shown.
import {choices} from './index.mjs';

export const methods = ['init', 'addFile', 'list', 'search', 'refine', 'rate', 'remove', 'clear',
  'exportLibrary', 'importLibrary', 'coverage'];
export const missingMethods = engine => methods.filter(name => typeof engine?.[name] !== 'function');

export const messages = {
  unsupported: 'This browser can’t read that audio format. Try an MP3, M4A or WAV file.',
  'too-large': 'This file is too large to analyze here.',
  'too-long': 'This recording is too long to analyze here.',
  'too-short': 'This recording is too short to compare. Use at least 3 seconds.',
  missing: 'That song is no longer in your library. Add it again to use it.',
  stale: 'Your songs changed in another tab. Search again.',
  ratings: 'Your ratings couldn’t be updated, so nothing was changed. Try again.',
  'ratings-full': 'Crate can’t hold any more ratings. Remove some first.',
  silent: 'There isn’t enough sound in this file to compare.',
  'storage-full': 'This device has no room left for more songs.',
  'storage-unavailable': 'This browser isn’t letting Crate save songs.',
  worker: 'The audio tools didn’t load. Check your connection and try again.',
  mismatch: 'That’s a different recording. Choose the same file you added before.',
  invalid: 'That isn’t a Crate sound library backup.',
};
export const messageFor = (error, fallback = 'Something went wrong. Try again.') =>
  Object.hasOwn(messages, error?.code ?? '') ? messages[error.code] : fallback;

// "Artist - Title.mp3" is a common file name. Anything else becomes the title alone.
export function nameParts(filename) {
  const base = String(filename).replace(/\.[a-z0-9]{1,5}$/i, '').replace(/_/g, ' ').trim();
  // Drop track numbers, but keep numeric artist names such as "311 - Song".
  const plain = base.replace(/^\d{1,3}\.\s+(?=\S)/, '').replace(/^(?:0\d{1,2}\s+-\s+|\d{1,3}\s+-\s+(?=.+\s[-–—]\s))/, '');
  const [, artist, title] = plain.match(/^(.+?)\s+[-–—]\s+(.+)$/) ?? [];
  return title ? {artist, title} : {artist: '', title: plain || base || 'Untitled song'};
}

export const plural = (n, word, many = word + 's') => `${n.toLocaleString('en-US')} ${n === 1 ? word : many}`;
export function clock(seconds) {
  const whole = Math.max(0, Math.floor(seconds));
  return Math.floor(whole / 60) + ':' + String(whole % 60).padStart(2, '0');
}
const fold = text => String(text ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
export function filterSongs(songs, text) {
  const words = fold(text).split(/\s+/).filter(Boolean);
  return songs.filter(song => {
    const haystack = fold(song.title) + ' ' + fold(song.artist);
    return words.every(word => haystack.includes(word));
  });
}

const focusLabels = {closest: 'Overall sound', rhythm: 'Similar rhythm', harmony: 'Similar notes and harmony', energy: 'Similar energy'};
const focusNeeds = {rhythm: ['tempo', 'a clear beat'], harmony: ['harmony', 'clear notes'], energy: ['dynamics', 'the energy']};
export function describeSettings(settings, part) {
  return [focusLabels[settings.focus], part, settings.closer && 'Closest only', settings.differentArtists && 'Different artists']
    .filter(Boolean).join(' · ');
}

export const wrapBackup = (library, picks) => ({type: 'crate-sound-library', version: 1, library, picks: [...picks]});
export function readBackup(text) {
  try {
    const data = JSON.parse(text);
    if (data?.type === 'crate-sound-library' && data.version === 1 && data.library && Array.isArray(data.picks))
      return {library: data.library, picks: data.picks.filter(id => typeof id === 'string')};
  } catch {}
  throw Object.assign(new Error('Invalid backup'), {code: 'invalid'});
}

// "Sounds like A", "A and B", or "A and 3 more", so long titles stay readable.
export function blendTitle(titles) {
  const [first, second] = titles;
  return 'Sounds like ' + (titles.length < 2 ? first : titles.length === 2 ? `${first} and ${second}` : `${first} and ${titles.length - 1} more`);
}

const mostBlended = 4;   // Besides the starting song.
const picksKey = 'crate-v2-sound-picks';
const songsShown = 40, matchesShown = 10, errorsShown = 20;
const permissions = () => ({analyze: true, store: true, play: true});

export async function mount({createEngine, storage = () => globalThis.localStorage}) {
  const $ = id => document.getElementById(id);
  const audio = $('audio');
  const files = new Map();   // Recordings chosen in this visit. Never saved.
  let lasting = true;        // False when this browser forbids saving.
  let picks = new Set(), songs = [], songLimit = songsShown, editing = false;
  let engine, adding, answer, seed, settings, run = 0, rated, playing, playUrl, wanted, returnTo;

  // Helpers
  let speech = 0;
  function say(text) {
    clearTimeout(speech);
    $('live').textContent = '';
    speech = setTimeout(() => { $('live').textContent = text; }, 60);
  }
  function notify(text) {
    $('noticeText').textContent = text;
    $('notice').hidden = !text;
    if (text) say(text);
  }
  function add(parent, tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    parent.append(node);
    return node;
  }
  function icon(parent, name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#i-' + name);
    svg.append(use);
    parent.append(svg);
  }
  function button(parent, text, action, label) {
    const node = add(parent, 'button', text);
    node.type = 'button';
    if (label) node.setAttribute('aria-label', label);
    node.onclick = action;
    return node;
  }
  const songOf = id => songs.find(song => song.id === id);
  const titleOf = song => song?.title || 'Untitled song';
  // The page never reports an engine failure in the engine's own words.
  const guard = action => async (...args) => {
    try { await action(...args); } catch (error) { notify(messageFor(error)); }
  };
  function ask(title, text, action) {
    const dialog = $('ask');
    $('askTitle').textContent = title;
    $('askText').textContent = text;
    $('askYes').textContent = action;
    return new Promise(resolve => {
      dialog.returnValue = '';
      dialog.onclose = () => resolve(dialog.returnValue === 'yes');
      dialog.showModal();
    });
  }
  $('askNo').onclick = () => $('ask').close();
  $('askYes').onclick = () => $('ask').close('yes');
  $('noticeClose').onclick = () => { notify(''); $('libraryHeading').focus(); };
  function save(name, text, type) {
    const link = document.createElement('a');
    link.download = name;
    link.href = URL.createObjectURL(new Blob([text], {type}));
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  const offline = () => { $('offline').hidden = navigator.onLine !== false; };
  window.addEventListener('online', offline);
  window.addEventListener('offline', offline);
  offline();

  // Player
  function paintPlayers() {
    for (const node of document.querySelectorAll('[data-play]')) {
      const on = playing?.id === node.dataset.play && !audio.paused;
      if (node.dataset.on === String(on)) continue;
      node.dataset.on = on;
      node.replaceChildren();
      icon(node, on ? 'pause' : 'play');
      node.setAttribute('aria-label', (on ? 'Pause ' : 'Play ') + node.dataset.title);
    }
  }
  function playButton(parent, song) {
    if (song.permissions?.play !== true) return;
    const node = button(parent, '', () => {
      if (playing?.id === song.id && (!playing.part || !audio.paused)) audio.paused ? resume() : audio.pause();
      else play(song.id);
    });
    node.className = 'round';
    node.dataset.play = song.id;
    node.dataset.title = titleOf(song);
  }
  function silence() {
    playing = wanted = undefined;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    if (playUrl) URL.revokeObjectURL(playUrl);
    playUrl = undefined;
  }
  async function resume() {
    const token = playing;
    $('failure').textContent = '';
    try { await audio.play(); }
    catch (error) {
      if (playing === token && error.name !== 'AbortError')
        $('failure').textContent = 'Couldn’t play this file. It may have moved, or this browser may not support it.';
    }
  }
  function play(id, part) {
    const song = songOf(id);
    if (!song) return;
    silence();
    returnTo = document.activeElement;
    const file = files.get(id);
    $('player').hidden = false;
    $('failure').textContent = '';
    $('now').textContent = titleOf(song) + (song.artist ? ' · ' + song.artist : '');
    audio.hidden = !file;
    $('relink').hidden = Boolean(file);
    if (!file) {
      wanted = {id, part};
      $('relinkText').textContent = 'Crate saved measurements of this song, not the audio. Choose its file again to listen.';
      $('relinkFile').focus();
      paintPlayers();
      return;
    }
    playing = {id, part, end: part?.end};
    playUrl = URL.createObjectURL(file);
    audio.src = playUrl;
    audio.currentTime = part?.start ?? 0;
    resume();
  }
  audio.onplay = audio.onpause = audio.onended = paintPlayers;
  audio.ontimeupdate = () => {
    if (audio.currentTime >= playing?.end) {
      audio.pause();
      playing.end = undefined;
    }
  };
  function closePlayer() {
    silence();
    $('player').hidden = true;
    paintPlayers();
  }
  $('stop').onclick = () => {
    closePlayer();
    (returnTo?.isConnected ? returnTo : $('libraryHeading')).focus();
  };
  $('relinkFile').onchange = async () => {
    const [file] = $('relinkFile').files;
    $('relinkFile').value = '';
    const target = wanted;
    if (!file || !target) return;
    const song = songOf(target.id);
    $('failure').textContent = '';
    $('relinkFile').disabled = true;
    try {
      await engine.addFile(file, {permissions: permissions(), title: song.title, artist: song.artist ?? '',
        expectId: target.id, signal: AbortSignal.timeout(120000), onProgress() {}});
      files.set(target.id, file);
      if (wanted === target) {
        const back = returnTo;
        play(target.id, target.part);
        returnTo = back;
        audio.focus();
      }
    } catch (error) {
      if (wanted === target) $('failure').textContent = messageFor(error, 'Couldn’t open that file. Try again.');
    } finally { $('relinkFile').disabled = false; }
  };

  // Library
  async function refresh() {
    songs = [...await engine.list()].sort((a, b) =>
      titleOf(a).localeCompare(titleOf(b), undefined, {sensitivity: 'base', numeric: true}) || (a.id < b.id ? -1 : 1));
    const known = new Set(songs.map(song => song.id));
    const kept = [...picks].filter(id => known.has(id));
    // A temporary library is not the real one, so it must not erase picks that belong to that.
    if (kept.length !== picks.size && lasting) { picks = new Set(kept); savePicks(); }
    const empty = !songs.length;
    $('library').classList.toggle('empty', empty);
    $('library').setAttribute('aria-busy', 'false');
    $('intro').hidden = songs.length > 1;
    $('intro').textContent = empty ? 'Add songs from this device to start. Crate measures how each one sounds.'
      : 'Add at least one more song so there’s something to compare.';
    $('count').textContent = empty ? '' : plural(songs.length, 'song');
    $('browse').hidden = $('manage').hidden = empty;
    $('adding').hidden = false;
    if (songs.length < 2) $('adding').open = true;
    paintKept(false);
    if (seed) {
      for (const id of seed.blend.keys()) if (!known.has(id)) seed.blend.delete(id);
      if (known.has(seed.id)) paintBlend();
    }
    $('filterBox').hidden = songs.length <= 8;
    if ($('filterBox').hidden) $('filter').value = '';
    if (empty) { editing = false; $('edit').setAttribute('aria-pressed', 'false'); }
    paintSongs();
    paintPicks();
    try {
      const {measured = {}} = await engine.coverage();
      const parts = [['tempo', 'tempo'], ['harmony', 'notes'], ['dynamics', 'energy']]
        .filter(([key]) => Number.isSafeInteger(measured[key])).map(([key, word]) => `${word} for ${measured[key]}`);
      $('coverage').textContent = parts.length ? `Of ${plural(songs.length, 'song')}, Crate could measure ${parts.join(', ')}.` : '';
    } catch { $('coverage').textContent = ''; }
  }
  function words(parent, song, tag = 'span') {
    const box = add(parent, 'span', undefined, 'words');
    add(box, tag, titleOf(song), 'title');
    if (song.artist) add(box, 'span', song.artist, 'artist');
    return box;
  }
  function paintSongs() {
    const found = filterSongs(songs, $('filter').value);
    $('songs').replaceChildren();
    for (const song of found.slice(0, songLimit)) {
      const row = add($('songs'), 'li');
      row.classList.toggle('now', song.id === seed?.id);
      row.dataset.id = song.id;
      if (editing) {
        words(row, song);
        button(row, 'Delete', guard(() => removeSong(song)), 'Delete ' + titleOf(song)).className = 'danger';
        continue;
      }
      playButton(row, song);
      const pick = button(row, '', () => choose(song.id));
      pick.className = 'pick';
      words(pick, song);
      const go = add(pick, 'span', undefined, 'go');
      icon(go, 'wave');
      add(go, 'span', 'Find similar');
      pick.setAttribute('aria-label', `Find songs that sound like ${titleOf(song)}${song.artist ? ' by ' + song.artist : ''}`);
      if (song.id === seed?.id) pick.setAttribute('aria-current', 'true');
    }
    if (!found.length && songs.length) add($('songs'), 'li', 'No songs match. Try fewer words.', 'hint');
    $('moreSongs').hidden = found.length <= songLimit;
    paintPlayers();
    return found.length;
  }
  $('filter').oninput = () => {
    songLimit = songsShown;
    const count = paintSongs();
    say(count ? plural(count, 'song') + ' found' : 'No songs match');
  };
  $('moreSongs').onclick = () => {
    const from = songLimit;
    songLimit += songsShown;
    paintSongs();
    $('songs').children[from]?.querySelector('button:last-child')?.focus();
  };
  $('edit').onclick = () => {
    editing = !editing;
    $('edit').setAttribute('aria-pressed', editing);
    paintSongs();
    say(editing ? 'Delete buttons are showing in your songs' : 'Delete buttons are hidden');
    if (editing) $('songs').scrollIntoView({block: 'center'});
  };
  async function removeSong(song) {
    if (!await ask(`Delete “${titleOf(song)}”?`, 'This removes its measurements, ratings and saved pick from this device. Your audio file stays where it is.', 'Delete song')) return;
    const position = [...$('songs').children].findIndex(row => row.dataset.id === song.id);
    await engine.remove(song.id);
    files.delete(song.id);
    if (playing?.id === song.id || wanted?.id === song.id) closePlayer();
    if (seed?.id === song.id) hideMatches();
    await refresh();
    say(`Deleted ${titleOf(song)}`);
    const rows = $('songs').children;
    (rows[Math.min(position, rows.length - 1)]?.querySelector('button') ?? $('libraryHeading')).focus();
    if (seed) await update({fresh: true, quiet: true});
  }

  // Adding
  const setBusy = busy => {
    $('files').disabled = busy || !$('consent').checked;
    for (const id of ['clear', 'deleteKept', 'import', 'edit', 'export']) $(id).disabled = busy;
    $('working').hidden = !busy;
  };
  $('consent').onchange = () => {
    if (!$('consent').checked) adding?.abort();
    setBusy(Boolean(adding));
    paintKept(true);
  };
  // Withdrawing permission stops adding. Say what is still saved and offer to delete it.
  let withdrawn = false;
  function paintKept(changed) {
    if (changed) withdrawn = !$('consent').checked;
    const show = withdrawn && songs.length > 0;
    if (show && $('kept').hidden) say('Nothing new can be added. Measurements of songs you already added are still saved on this device.');
    $('kept').hidden = !show;
  }
  $('cancel').onclick = () => adding?.abort();
  $('files').onchange = guard(async () => {
    const chosen = [...$('files').files];
    $('files').value = '';
    if (!chosen.length || !$('consent').checked || adding) return;
    const {signal} = adding = new AbortController();
    const problems = [];
    let added = 0, existing = 0, full = false, focusLost = false;
    $('problems').hidden = true;
    $('errors').replaceChildren();
    setBusy(true);
    $('cancel').focus();
    say(`Analyzing ${plural(chosen.length, 'song')}`);
    for (const [i, file] of chosen.entries()) {
      if (signal.aborted || full) break;
      const {title, artist} = nameParts(file.name);
      $('step').textContent = chosen.length > 1 ? `Analyzing ${i + 1} of ${chosen.length}: ${title}` : `Analyzing ${title}`;
      const onProgress = done => {
        if (!signal.aborted && Number.isFinite(done)) $('bar').value = (i + Math.min(1, Math.max(0, done))) / chosen.length;
      };
      onProgress(0);
      try {
        const {status, song} = await engine.addFile(file, {permissions: permissions(), title, artist, signal, onProgress});
        files.set(song.id, file);
        if (status === 'existing') existing++;
        else added++;
      } catch (error) {
        if (signal.aborted) break;
        full = error?.code === 'storage-full';
        problems.push([file.name, messageFor(error, 'Couldn’t analyze this file.')]);
      }
    }
    adding = undefined;
    focusLost = $('working').contains(document.activeElement);
    setBusy(false);
    await refresh();
    const summary = [signal.aborted && 'Stopped.', (added || !existing) && `${plural(added, 'song')} added.`,
      existing && `${plural(existing, 'song was', 'songs were')} already here and ${existing === 1 ? 'is' : 'are'} ready to play.`,
      !full && problems.length && `${plural(problems.length, 'file')} couldn’t be added.`,
      full && 'This device ran out of room, so the rest weren’t added. Delete some songs or free up space, then try again.']
      .filter(Boolean).join(' ');
    $('problems').hidden = !problems.length;
    $('problemsText').textContent = problems.length ? summary : '';
    for (const [name, text] of problems.slice(0, errorsShown)) add($('errors'), 'li', `${name}: ${text}`);
    if (problems.length > errorsShown) add($('errors'), 'li', `And ${problems.length - errorsShown} more.`);
    if (full) $('manage').open = true;
    if (added && songs.length > 1) $('adding').open = Boolean(problems.length);
    if (focusLost) $('libraryHeading').focus();
    say(summary);
    if (added && seed) await update({fresh: true, quiet: true});
  });

  // Matching
  const parts = song => choices(song.sections);
  function hideMatches() {
    run++;
    seed = answer = rated = undefined;
    $('matches').hidden = true;
    $('results').replaceChildren();
  }
  function choose(id) {
    const song = songOf(id);
    if (!song) return;
    seed = {id, blend: new Map(), strategy: 'blend'};
    answer = rated = undefined;
    settings = {focus: 'closest', closer: false, differentArtists: false, limit: matchesShown};
    $('matches').hidden = false;
    $('refine').open = false;
    $('notes').hidden = $('rated').hidden = $('moreResults').hidden = true;
    $('results').replaceChildren();
    document.querySelector('[name=focus][value=closest]').checked = true;
    $('closer').checked = $('others').checked = false;
    document.querySelector('[name=strategy][value=blend]').checked = true;
    $('part').replaceChildren(new Option('Whole song', ''));
    for (const {index} of parts(song)) {
      const {start, end} = song.sections[index];
      $('part').add(new Option(`${clock(start)} to ${clock(end)}`, index));
    }
    $('partBox').hidden = !parts(song).length;
    $('hearPart').hidden = song.permissions?.play !== true;
    $('blendSong').value = '';
    paintBlend();
    paintSongs();
    $('matchesHeading').focus();
    update({fresh: true});
  }
  // Blending. The chosen songs live in seed.blend as id -> weight.
  function paintBlend() {
    const chosen = [seed.id, ...seed.blend.keys()].map(songOf);
    const blending = chosen.length > 1, full = seed.blend.size >= mostBlended;
    $('matchesHeading').textContent = blendTitle(chosen.map(titleOf));
    const missing = [];
    for (const [focus, [need, words]] of Object.entries(focusNeeds)) {
      const measured = chosen.some(song => song.measured?.includes(need));
      const input = document.querySelector(`[name=focus][value=${focus}]`);
      if (!measured && input.checked) document.querySelector('[name=focus][value=closest]').checked = true;
      input.disabled = !measured;
      if (!measured) missing.push(words);
    }
    $('focusHint').textContent = missing.length ? `Crate couldn’t measure ${new Intl.ListFormat('en', {type: 'disjunction'}).format(missing)} in ${blending ? 'these songs' : 'this song'}.` : '';
    if (blending) { seed.section = undefined; $('part').value = ''; }
    $('part').disabled = blending;
    $('partHint').hidden = !blending;
    // A blend of every song would leave nothing to find.
    const others = songs.filter(song => song.id !== seed.id && !seed.blend.has(song.id));
    const room = !full && others.length > 1;
    $('blend').hidden = !blending && !room;
    $('blendAdd').hidden = !room;
    const picked = $('blendSong').value;
    $('blendSong').replaceChildren(new Option('Choose a song', ''),
      ...others.map(song => new Option(titleOf(song) + (song.artist ? ' · ' + song.artist : ''), song.id)));
    $('blendSong').value = others.some(song => song.id === picked) ? picked : '';
    $('blendHint').textContent = full ? 'Five songs is the most you can blend.'
      : !room ? 'Add more songs to your library to blend more.'
        : `Blend up to five songs, counting ${titleOf(chosen[0])}.`;
    $('strategy').hidden = $('blendList').hidden = !blending;
    $('blendList').replaceChildren();
    for (const [id, weight] of seed.blend) {
      const song = songOf(id), title = titleOf(song), row = add($('blendList'), 'li');
      row.dataset.id = id;
      words(row, song);
      const more = button(row, 'Count more', () => {
        const on = seed.blend.get(id) !== 2;
        seed.blend.set(id, on ? 2 : 1);
        more.setAttribute('aria-pressed', on);
        rated = undefined;
        update({fresh: true, message: on ? `${title} counts more.` : `${title} counts the same as the first song.`});
      }, `Count ${title} more`);
      more.setAttribute('aria-pressed', weight === 2);
      button(row, 'Remove', () => {
        const index = [...$('blendList').children].indexOf(row);
        seed.blend.delete(id);
        changeBlend(`Removed ${title} from the blend.`);
        const rows = $('blendList').children;
        (rows[Math.min(index, rows.length - 1)]?.querySelector('button:last-child') ?? $('blendSong')).focus();
      }, `Remove ${title} from the blend`);
    }
  }
  function changeBlend(message) {
    rated = undefined;
    paintBlend();
    update({fresh: true, message});
  }
  $('blendButton').onclick = () => {
    const song = songOf($('blendSong').value);
    if (!song) {
      say('Choose a song to blend in first.');
      $('blendSong').focus();
      return;
    }
    seed.blend.set(song.id, 1);
    changeBlend(`Added ${titleOf(song)} to the blend.`);
    ($('blendAdd').hidden ? $('blendList').lastElementChild.querySelector('button:last-child') : $('blendSong')).focus();
  };
  for (const node of document.querySelectorAll('[name=strategy]')) node.onchange = () => {
    seed.strategy = node.value;
    rated = undefined;
    update({fresh: true});
  };
  async function update({fresh = false, quiet = false, limit = matchesShown, message = ''} = {}) {
    const token = ++run;
    settings = {focus: document.querySelector('[name=focus]:checked').value, closer: $('closer').checked,
      differentArtists: $('others').checked, limit};
    const partText = seed.section === undefined ? '' : $('part').selectedOptions[0].textContent;
    const blend = [...seed.blend].map(([id, weight]) => ({id, weight}));
    $('refineSummary').textContent = describeSettings(settings, blend.length ? `Blend of ${blend.length + 1}` : partText);
    $('results').setAttribute('aria-busy', 'true');
    if (!$('results').children.length) $('matchesText').textContent = 'Comparing your songs…';
    try {
      const search = () => engine.search({id: seed.id, section: seed.section,
        ...(blend.length ? {blend, strategy: seed.strategy} : {}), settings: {...settings}});
      let next;
      if (fresh || !answer) next = await search();
      else try { next = await engine.refine(answer.token, {...settings}); }
      catch (error) {
        if (error?.code !== 'stale') throw error;
        if (token !== run) return false;
        next = await search();
      }
      if (token !== run) return false;
      answer = next;
      paintMatches(partText);
      if (!quiet) say([message, $('matchesText').textContent, ...(answer.notes ?? [])].filter(Boolean).join(' '));
      return true;
    } catch (error) {
      if (token !== run) return false;
      answer = undefined;
      $('results').replaceChildren();
      $('moreResults').hidden = $('rated').hidden = $('notes').hidden = true;
      $('matchesText').textContent = messageFor(error, 'Couldn’t compare your songs. Try again.');
      say($('matchesText').textContent);
      return false;
    } finally { if (token === run) $('results').setAttribute('aria-busy', 'false'); }
  }
  function paintMatches(partText) {
    const {results, notes = [], searched = 0, more, ratings = {}} = answer;
    const active = document.activeElement;
    const card = active?.closest?.('#results>li')?.dataset.id;
    const role = active?.dataset?.role;
    const opened = new Set([...$('results').querySelectorAll('.why[open]')].map(node => node.closest('li').dataset.id));
    $('results').replaceChildren();
    const from = partText ? ` to the part from ${partText}` : '';
    $('matchesText').textContent = [
      results.length ? `${plural(results.length, 'match', 'matches')}, ${seed.blend.size && seed.strategy === 'each'
        ? 'taking turns between your chosen songs' : 'closest first' + from}.`
        : songs.length < 2 ? 'Add another song to compare with this one.'
          : settings.closer || settings.differentArtists ? 'Nothing fits these settings. Turn one off under Refine to see more.'
            : `Nothing sounds close enough${from}. ${seed.blend.size ? 'Remove a song from the blend' : 'Try another part'} or add more songs.`,
      results.length && searched ? `Compared ${plural(searched, 'song')}.` : '',
    ].filter(Boolean).join(' ');
    // Engine notes, such as no clear beat in the starting song, change what the matches mean.
    $('notes').replaceChildren();
    for (const note of notes) add($('notes'), 'li', note);
    $('notes').hidden = !notes.length;
    for (const [i, result] of results.entries()) paintResult(result, i, ratings[result.id], opened.has(result.id));
    $('moreResults').hidden = !more;
    const count = Object.keys(ratings).length;
    $('ratings').hidden = !count;
    $('ratingsText').textContent = `${plural(count, 'rating')} shaping these matches`;
    $('rated').hidden = !rated;
    if (rated) $('ratedText').textContent = rated.text;
    paintPlayers();
    if (card) {
      const row = [...$('results').children].find(node => node.dataset.id === card);
      const target = row?.querySelector(`[data-role="${role}"]`) ?? (rated ? $('undo') : $('matchesHeading'));
      target.focus();
    }
  }
  function paintResult(result, i, rating, open) {
    const song = {...songOf(result.id), ...result, permissions: songOf(result.id)?.permissions};
    const title = titleOf(song);
    const card = add($('results'), 'li');
    card.className = 'card';
    card.dataset.id = result.id;
    add(card, 'span', String(i + 1), 'rank').setAttribute('aria-hidden', 'true');
    playButton(card, song);
    if (song.permissions?.play !== true) add(card, 'span');
    else card.querySelector('.round').dataset.role = 'play';
    words(card, song, 'h3');
    const keep = button(card, '', () => {
      if (picks.delete(result.id)) say(`Removed ${title} from saved picks`);
      else { picks.add(result.id); say(`Saved ${title}`); }
      paintKeep();
      savePicks();
      paintPicks();
    });
    const paintKeep = () => {
      const on = picks.has(result.id);
      keep.textContent = on ? 'Saved' : 'Save';
      keep.setAttribute('aria-pressed', on);
      keep.setAttribute('aria-label', (on ? 'Saved ' : 'Save ') + title);
    };
    keep.dataset.keep = result.id;
    keep.dataset.role = 'keep';
    keep.paint = paintKeep;
    paintKeep();
    const {summary, similar = [], different = [], limits = []} = result.explanation ?? {};
    if (summary) add(card, 'p', summary, 'about');
    if (Number.isFinite(result.section?.start) && Number.isFinite(result.section.end))
      add(card, 'p', `Closest part: ${clock(result.section.start)} to ${clock(result.section.end)}`, 'about');
    const links = add(card, 'div', undefined, 'links');
    for (const [value, text] of [[1, 'More like this'], [-1, 'Less like this']]) {
      const node = button(links, text, guard(() => rate(result.id, title, rating === value ? 0 : value)), `${text}: ${title}`);
      node.setAttribute('aria-pressed', rating === value);
      node.dataset.role = 'rate' + value;
    }
    button(links, 'Search from this', () => choose(result.id), `Search from ${title}`);
    if (similar.length || different.length || limits.length) {
      const why = add(card, 'details', undefined, 'why');
      why.open = open;
      const toggle = add(why, 'summary', 'How it compares');
      toggle.dataset.role = 'why';
      toggle.setAttribute('aria-label', `How it compares: ${title}`);
      for (const [name, lines] of [['What’s similar', similar], ['What’s different', different], ['What Crate can’t tell', limits]]) {
        if (!lines.length) continue;
        add(why, 'h4', name);
        const list = add(why, 'ul');
        for (const line of lines) add(list, 'li', line);
      }
    }
  }
  async function rate(id, title, value, undoing = false) {
    if (!answer) return;
    const previous = answer.ratings?.[id] ?? 0;
    await engine.rate({token: answer.token, id, value, undo: undoing});
    const text = value > 0 ? `Leaning toward “${title}”.` : value < 0 ? `Leaning away from “${title}”.` : `Rating removed for “${title}”.`;
    rated = undoing ? undefined : {id, title, previous, text};
    await update({limit: settings.limit, message: text});
  }
  $('undo').onclick = guard(async () => {
    if (!rated) return;
    const {id, title, previous} = rated;
    await rate(id, title, previous, true);
    const row = [...$('results').children].find(node => node.dataset.id === id);
    (row?.querySelector('[data-role^=rate]') ?? $('matchesHeading')).focus();
  });
  $('forget').onclick = guard(async () => {
    if (!answer) return;
    for (const id of Object.keys(answer.ratings ?? {})) await engine.rate({token: answer.token, id, value: 0});
    rated = undefined;
    await update({message: 'Ratings cleared.'});
    $('refine').querySelector('summary').focus();
  });
  for (const node of document.querySelectorAll('[name=focus],#closer,#others')) node.onchange = () => {
    rated = undefined;
    update();
  };
  $('part').onchange = () => {
    seed.section = $('part').value === '' ? undefined : Number($('part').value);
    rated = undefined;
    update({fresh: true});
  };
  $('hearPart').onclick = () => play(seed.id, songOf(seed.id)?.sections?.[seed.section]);
  $('moreResults').onclick = async () => {
    const from = $('results').children.length;
    if (await update({limit: settings.limit + matchesShown}))
      ($('results').children[from]?.querySelector('button') ?? $('matchesHeading')).focus();
  };

  // Saved picks hold song ids only.
  function loadPicks() {
    try {
      const saved = JSON.parse(storage().getItem(picksKey));
      if (Array.isArray(saved)) picks = new Set(saved.filter(id => typeof id === 'string'));
    } catch {}
  }
  function savePicks() {
    try {
      if (picks.size) storage().setItem(picksKey, JSON.stringify([...picks]));
      else storage().removeItem(picksKey);
      return true;
    } catch {
      notify('Your picks couldn’t be saved on this device. They’ll last until you close this page.');
      return false;
    }
  }
  function paintPicks() {
    $('saved').hidden = !picks.size;
    $('savedCount').textContent = picks.size || '';
    $('picks').replaceChildren();
    for (const id of picks) {
      const song = songOf(id);
      if (!song) continue;
      const row = add($('picks'), 'li');
      playButton(row, song);
      words(row, song);
      button(row, 'Remove', () => {
        const next = row.nextElementSibling ?? row.previousElementSibling;
        const index = [...$('picks').children].indexOf(next === row.nextElementSibling ? row : next);
        picks.delete(id);
        savePicks();
        paintPicks();
        for (const node of document.querySelectorAll('[data-keep]')) node.paint();
        say(`Removed ${titleOf(song)} from saved picks`);
        ($('picks').children[index]?.querySelector('button:last-child') ?? $('libraryHeading')).focus();
      }, `Remove ${titleOf(song)} from saved picks`);
    }
    paintPlayers();
  }
  $('picksText').onclick = () => save('crate-picks.txt',
    [...picks].map(songOf).filter(Boolean).map(song => (song.artist ? song.artist + ' - ' : '') + titleOf(song)).join('\n') + '\n', 'text/plain');

  // Backup and deletion
  $('export').onclick = guard(async () => {
    save('crate-sound-library.json', JSON.stringify(wrapBackup(await engine.exportLibrary(), picks)), 'application/json');
    say('Backup ready');
  });
  $('import').onchange = guard(async () => {
    const [file] = $('import').files;
    $('import').value = '';
    if (!file) return;
    const {library, picks: saved} = readBackup(await file.text());
    if (!await ask('Restore this backup?', 'Its songs will join the ones you have now. Only restore a library made from songs you have permission to analyze and play.', 'Restore')) return;
    const {added = 0, existing = 0, rejected = 0} = await engine.importLibrary(library);
    for (const id of saved) picks.add(id);
    await refresh();   // Drops picks for songs that are not in the library.
    savePicks();
    notify([`${plural(added, 'song')} restored.`, existing && `${plural(existing, 'song was', 'songs were')} already here.`,
      rejected && `${plural(rejected, 'song')} couldn’t be restored.`].filter(Boolean).join(' '));
    if (seed) await update({fresh: true, quiet: true});
  });
  $('clear').onclick = $('deleteKept').onclick = async () => {
    if (adding) return;
    if (!await ask('Delete everything?', `This removes ${plural(songs.length, 'song')}, all ratings and your saved picks from this device. Your audio files stay where they are. It can’t be undone unless you saved a backup.`, 'Delete everything')) return;
    let failed = false;
    try { await engine.clear(); } catch { failed = true; }
    closePlayer();
    hideMatches();
    if (!failed) {
      files.clear();
      picks.clear();
      failed = !savePicks();
      $('consent').checked = withdrawn = false;
      setBusy(false);
      $('manage').open = false;
      $('problems').hidden = true;
      $('filter').value = '';
    }
    try { await refresh(); } catch { failed = true; }
    if (failed) notify('Not everything could be deleted. Try again.');
    else { notify(''); say('Everything was deleted'); }
    $('libraryHeading').focus();
  };

  // Start
  let stage = 'load';
  try {
    engine = await createEngine();
    if (missingMethods(engine).length) throw Error('Engine is missing: ' + missingMethods(engine).join(', '));
    stage = 'open';
    const {persistent} = await engine.init();
    lasting = persistent !== false;
    loadPicks();
    engine.subscribe?.(guard(async () => {
      await refresh();
      for (const id of files.keys()) if (!songOf(id)) files.delete(id);
      if (playing && !songOf(playing.id)) closePlayer();
      if (seed && !songOf(seed.id)) hideMatches();
      else if (seed) await update({fresh: true, quiet: true});
    }));
    await refresh();
    if (persistent === false)
      notify('This browser won’t keep your songs after you close the page. Save a backup if you want to use them again.');
  } catch (error) {
    console.error(error);
    $('library').setAttribute('aria-busy', 'false');
    $('intro').hidden = false;
    $('intro').textContent = stage === 'open'
      ? messageFor(error, 'Your sound library couldn’t be opened. Nothing was deleted. Try again.')
      : navigator.onLine === false ? 'You’re offline, and sound search isn’t loaded yet. Reconnect, then try again.'
        : 'Sound search didn’t load. Try again.';
    say($('intro').textContent);
    $('retry').hidden = false;
    $('retry').onclick = () => location.reload();
  }
}

if (globalThis.document?.body?.dataset.page === 'sound')
  mount({createEngine: async () => (await import('../integration/engine.mjs')).createEngine()});
