"""Simulated music services and audio AI, shared by the pipeline and control tests. Fake data only."""
import shutil
from pathlib import Path

root = Path(__file__).resolve().parents[1]
HOOK = r"""
window.sim = {
  // Every artist is a point in sound space; songs sit near their artist. ai/net are milliseconds.
  start({ai=60, net=40, mb='ok', deezer='ok', related=30, preview='ok'}={}) {
    const S = window.simlog = {heard:[], asked:{}, llm:0};
    const rng = (n) => { let x = 7 + n * 7919; return () => (x = (x * 16807) % 2147483647) / 2147483647 - 0.5; };
    const vec = (n, near) => { const r = rng(n); return unit(Float32Array.from({length:512}, (_, i) => r() + (near ? near[i] * 14 : 0))); };
    const seed = vec(1);
    const name = (i) => `Artist ${i}`;
    const track = (i, k, id) => ({id: i * 100 + k, title: `Tune ${i}-${k}`, preview: `https://media.example/${i}-${k}`, artist: {id: i, name: name(i)}, album: {}});
    const bump = (k) => { S.asked[k] = (S.asked[k] || 0) + 1; };
    jsonp = async (u) => {
      bump('jsonp'); await sleep(net);
      if (deezer === 'down') throw new Error('down');
      if (deezer === 'hang') { await sleep(8000); throw new Error('timed out'); }
      if (u.includes('search/track')) { const m = decodeURIComponent(u).match(/Tune (\d+)-(\d+)/); return {data: m && +m[1] < 900 ? [track(+m[1], +m[2])] : []}; }
      if (u.includes('/related')) return {data: related ? Array.from({length: related}, (_, i) => ({id: i + 10, name: name(i + 10), nb_fan: 1000 * (i + 1)})) : []};
      if (u.includes('search/artist')) { const q = decodeURIComponent(u.match(/q=([^&]*)/)[1]); const i = +(q.match(/\d+/) || [1])[0]; return {data: [{id: i, name: q, nb_fan: 5000}]}; }
      if (u.includes('/top')) { const i = +u.match(/artist\/(\d+)/)[1]; return {data: Array.from({length: 10}, (_, k) => track(i, k))}; }
      if (u.includes('search/playlist')) return {data: [{id: 1}, {id: 2}]};
      if (u.includes('/playlist/')) return {data: Array.from({length: 20}, (_, i) => track(i + 60, 0))};
      return {data: [], results: []};
    };
    window.fetch = ((real) => async (u, o) => {
      u = String(u);
      if (u.includes('musicbrainz')) { bump('mb'); await sleep(net);
        if (mb === 'down') throw new Error('down');
        if (mb === 'hang') await new Promise((_, no) => o.signal.addEventListener('abort', () => no(new Error('abort'))));
        const q = decodeURIComponent(u).match(/artist:"([^"]*)"/)?.[1] || 'x';
        return new Response(JSON.stringify(u.includes('query') ? {artists: [{id: 'm' + q, name: q, score: 100, tags: [{name: 'indie rock', count: 5}], 'life-span': {begin: String(1970 + ((+(q.match(/\d+/) || [0])[0]) * 7) % 50)}}]} : {genres: [{name: 'indie rock', count: 5}]})); }
      if (/wikidata|listenbrainz/.test(u)) { await sleep(net); return new Response('[]'); }
      return real(u, o);
    })(window.fetch);
    fetchPreview = async (s) => { await sleep(net); return preview === 'dead' ? null : new ArrayBuffer(8); };
    let cur; prepareAudio = async (r) => (await fetchPreview(r)) ? [new Float32Array(4)] : null;
    let free = Promise.resolve();
    embedChunks = async (chunks, catalog, job) => { const run = free.then(() => sleep(ai)); free = run; await run; check(job); return vec(99); };
    const listen0 = listenTo;
    listenTo = async (r, job, extra = {}) => { check(job); if (preview === 'dead' && r.id !== 'seed') return null; await sleep(net); await embedChunks([], true, job); check(job);
      S.heard.push(r.artist); const i = +(r.artist.match(/\d+/) || [0])[0]; const s = {...r, ...extra, emb: vec(i * 13 + String(r.id).length, i % 3 ? seed : null)}; await saveSong(s); return s; };
    measureBuffer = async () => ({bpm: 144, loud: -16, swing: 12});
    writeReview = () => { S.llm++; };
    warmUp = async () => {};
    songs.set('seed', {id: 'seed', title: 'Seed', artist: 'Artist 1', emb: seed, twoClips: true, genre: 'Alternative', year: '1999'}); libVersion++;
    picked = ['seed']; renderPicked();
  },
  state: () => lastSearch?.state, keys: () => (lastSearch?.state?.groups || []).map(g => g.key),
  picked: () => picked, size: () => songs.size, sizes: () => sim.keys().map(k => fans[k]),
  second: () => { songs.set('seed2', {id:'seed2', title:'Other', artist:'Artist 2', emb: unit(Float32Array.from({length:512}, (_, i) => Math.sin(i * 1.7))), twoClips:true, genre:'Pop', year:'2015'}); libVersion++; picked = ['seed','seed2']; renderPicked(); },
  forget: () => { songs.clear(); libVersion++; recentLists = []; shownBefore = {}; breakdowns.clear(); lastSearch = null; localStorage.clear(); },
  empty: () => { songs.clear(); libVersion++; picked = []; renderPicked(); }, words: () => { textVector = async () => unit(Float32Array.from({length:512}, (_, i) => Math.cos(i))); },
  llm: () => { askLLM = async () => ({text: 'Soft guitars tie these songs together nicely.', model: 'a/Test-ONNX'}); },
  axis: (k) => { const t = TUNE.find(x => x.k === k); const g = lastSearch.state.groups; return g.reduce((a, x) => a + tuneAxis(x.songs[0], t, k === 'era' ? mbCache[x.key]?.begin : null, 1995), 0) / g.length; },
  recentArtists: () => recentLists.flatMap(l => l.tracks.map(t => t.artistKey)),
  recent: () => recentLists.length, finding: () => finding,
  names: (list) => list.map(primaryArtist), keysOf: (list) => list.map(songKey),
  ban: (key, artist) => { songs.set('b', {id:'b', title:'t', artist, emb:new Float32Array(512)}); libVersion++; taste.banned = [key]; carryForward(); return taste.banned; },
  ground: () => { const p = groundProfile(ALL_TRAITS.map(() => 1), {bpm:144, loud:-16}, [['midwest emo', 1]]); const z = w => p[ALL_TRAITS.findIndex(t => t.w === w)]; return {slow:z('slow'), classic:z('classic rock'), emo:z('midwest emo'), punchy:z('punchy and loud')}; },
};
"""


def launch(pw):
    return pw.chromium.launch(executable_path=shutil.which("google-chrome") or shutil.which("chromium"))


def opener(browser, errors):
    def fresh(before=None, **kw):
        context = browser.new_context(**kw)
        if before:
            context.add_init_script(before)
        p = context.new_page()
        p.set_default_timeout(15000)
        p.on("pageerror", lambda e: errors.append(str(e)))

        def router(r):
            u = r.request.url
            if "app.js?" in u:
                return r.fulfill(content_type="application/javascript", body=(root / "app.js").read_text() + HOOK)
            if u.startswith("http://localhost:3000/"):
                f = root / (u.split("?")[0].split("/")[-1] or "index.html")
                if f.is_file():
                    return r.fulfill(path=str(f))
            r.abort()

        p.route("**/*", router)
        p.goto("http://localhost:3000/")
        p.wait_for_function("!!window.sim && !!document.querySelector('.tune input')")
        return p

    return fresh
