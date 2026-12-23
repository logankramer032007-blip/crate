"""Search pipeline against simulated services: slow, failing and empty ones. Fake data; measures behaviour, not taste."""
import json, shutil, sys
from pathlib import Path
from playwright.sync_api import sync_playwright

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
        return new Response(JSON.stringify(u.includes('query') ? {artists: [{id: 'm' + q, name: q, score: 100, tags: [{name: 'indie rock', count: 5}]}]} : {genres: [{name: 'indie rock', count: 5}]})); }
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
  recent: () => recentLists.length, finding: () => finding,
  names: (list) => list.map(primaryArtist), keysOf: (list) => list.map(songKey),
  ban: (key, artist) => { songs.set('b', {id:'b', title:'t', artist, emb:new Float32Array(512)}); libVersion++; taste.banned = [key]; carryForward(); return taste.banned; },
  ground: () => { const p = groundProfile(ALL_TRAITS.map(() => 1), {bpm:144, loud:-16}, [['midwest emo', 1]]); const z = w => p[ALL_TRAITS.findIndex(t => t.w === w)]; return {slow:z('slow'), classic:z('classic rock'), emo:z('midwest emo'), punchy:z('punchy and loud')}; },
};
"""
JS = "async (o) => { const t = performance.now(); sim.start(o); document.querySelector('#find').click(); let first = null; for (;;) { await new Promise(r => setTimeout(r, 20)); const n = document.querySelectorAll('#resultList > li').length; if (n && first == null) first = performance.now() - t; const st = sim.state(); if (!sim.finding() || (st && !st.early && n)) break; if (performance.now() - t > (o.max || 60000)) return {timeout:true, status:document.querySelector('#findStatus').textContent}; } return {first, full: performance.now() - t, n: sim.keys().length, unique: new Set(sim.keys()).size, heard: simlog.heard.length, llm: simlog.llm, status: document.querySelector('#findStatus').textContent}; }"

with sync_playwright() as pw:
    b = pw.chromium.launch(executable_path=shutil.which("google-chrome") or shutil.which("chromium"))
    errors = []

    def fresh(**kw):
        p = b.new_context(**kw).new_page()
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

    p = fresh()
    got = p.evaluate(JS, {})
    print("healthy", json.dumps(got))
    assert got["n"] == got["unique"] == 15 and got["first"] < got["full"], got
    assert got["llm"] == 0, "the writing AI must wait to be asked"
    # Repeatable: the same search with the same data gives the same list.
    first = p.evaluate("sim.keys()")
    q = fresh(); q.evaluate(JS, {})
    assert set(first) == set(q.evaluate("sim.keys()")), "same inputs, different picks"

    slow = {"ai": 200, "net": 120}
    for label, opts, limit in [("genre service down", {"mb": "down"}, 14), ("genre service hangs", {"mb": "hang"}, 22), ("previews dead", {"preview": "dead"}, 30), ("no related artists", {"related": 0}, 20), ("catalog down", {"deezer": "down"}, 30)]:
        q = fresh()
        got = q.evaluate(JS, {**opts, "max": 60000})
        print(label, json.dumps(got))
        assert not got.get("timeout") and got["full"] < limit * 1000, (label, got)
        if label.startswith("genre") or label == "no related artists":
            assert got["n"] >= 10, (label, got)
        else:
            assert "No fresh matches" in got["status"], got

    # Cancel answers at once, keeps what is on screen, and the next search starts cleanly.
    q = fresh()
    q.evaluate("sim.start({ai:200, net:80}); document.querySelector('#find').click()")
    q.wait_for_function("document.querySelectorAll('#resultList > li').length >= 3", timeout=30000)
    q.click("#cancelFind")
    q.wait_for_function("!sim.finding()", timeout=1000)
    shown = q.locator("#resultList > li").count()
    assert shown >= 3 and "Stopped" in q.inner_text("#findStatus") and q.evaluate("sim.recent()") == 1
    q.wait_for_timeout(700)
    assert q.locator("#resultList > li").count() == shown and "Stopped" in q.inner_text("#findStatus"), "a stopped search kept going"
    q.click("#find")
    q.wait_for_function("sim.state() && !sim.state().early && !sim.finding() || sim.keys().length >= 10", timeout=60000)
    print("cancel and restart passed")

    # Using an early list freezes what is on screen; better finds join below it.
    q = fresh()
    q.evaluate("sim.start({ai:150, net:60}); document.querySelector('#find').click()")
    q.wait_for_function("document.querySelectorAll('#resultList > li').length >= 3", timeout=30000)
    q.evaluate("document.querySelector('#resultList .moreby').focus()")
    before = q.evaluate("sim.keys()")
    q.wait_for_function("!sim.state().early", timeout=60000)
    after = q.evaluate("sim.keys()")
    assert after[: len(before)] == before and len(after) == 15, (before, after)
    assert q.evaluate("document.activeElement.classList.contains('moreby')"), "focus lost"
    print("stable list passed")

    assert p.evaluate("sim.names(['Tyler, The Creator','Earth, Wind & Fire','Simon & Garfunkel','Drake, Future & Tems','Kool & The Gang','久石譲','A x B'])") == ["tyler the creator", "earth wind fire", "simon garfunkel", "drake", "kool the gang", "久石譲", "a"]
    k = p.evaluate("sim.keysOf([{title:'S (Remix)',artist:'A'},{title:'S',artist:'A'},{title:'S (feat. B)',artist:'A'},{title:'S - Remastered 2011',artist:'A'}])")
    assert k[0] != k[1] == k[2] == k[3], k
    assert "tyler the creator" in p.evaluate("sim.ban('tyler','Tyler, The Creator')")
    g = p.evaluate("sim.ground()")
    assert g["slow"] <= 0 and g["classic"] <= 0 and g["punchy"] <= 0 and g["emo"] > 1, g
    print("names, versions, saved bans and song reading passed")
    assert not errors, errors
    b.close()
