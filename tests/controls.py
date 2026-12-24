"""Press every control the way a visitor would, on simulated services. Prints one line per control."""
import io, json, tempfile, wave
from pathlib import Path
from playwright.sync_api import sync_playwright
from sim import launch, opener

results = []
ASYNC_KEYS = "sim.keys()"


def ok(name, good, note=""):
    results.append((name, bool(good), note))
    print(("works  " if good else "BROKEN ") + name + (f"  [{note}]" if note and not good else ""), flush=True)


def attempt(name, fn):
    try:
        out = fn()
        ok(name, out is not False, "" if out is not False else "unexpected result")
    except Exception as e:  # keep sweeping: one broken control shouldn't hide the next
        ok(name, False, str(e).split("\n")[0][:150])


def search(p, opts="{ai:15, net:10}"):
    p.evaluate(f"sim.start({opts})")
    p.click("#find")
    done(p)


def done(p, t=60000):
    p.wait_for_function("!sim.finding() && sim.keys().length > 0", timeout=t)


with sync_playwright() as pw:
    b = launch(pw)
    errors = []
    fresh = opener(b, errors)
    p = fresh(accept_downloads=True)
    search(p)
    rows = p.locator("#resultList > li")
    ok("search: 15 different artists, one song each", rows.count() == 15 and len(set(p.evaluate(ASYNC_KEYS))) == 15)

    def more():
        r = rows.nth(1); r.locator(".moreby").click()
        p.wait_for_function("document.querySelectorAll('.morelist .srow').length > 0")
        rows.nth(1).locator(".moreby").click(); return p.locator(".morelist").count() == 0
    attempt("More by (open, close)", more)

    def rate(kind, i):
        rows.nth(i).locator(f"[data-t={kind}]").first.click()
        return p.evaluate("k => JSON.parse(localStorage['crate.taste'])[k].length", {"like": "likes", "pass": "passes"}[kind]) >= 1
    attempt("Like", lambda: rate("like", 0))
    attempt("Pass", lambda: rate("pass", 2))

    def hide():
        k = p.evaluate("sim.keys()[3]"); btn = rows.nth(3).locator(".hideArtist"); btn.click()
        a = p.evaluate("k => JSON.parse(localStorage['crate.taste']).banned.includes(k)", k)
        btn.click(); return a and not p.evaluate("k => JSON.parse(localStorage['crate.taste']).banned.includes(k)", k)
    attempt("Hide artist and undo", hide)
    attempt("Outside links", lambda: rows.first.locator(".services a").count() >= 4 and all(rows.first.locator(".services a").nth(i).get_attribute("href").startswith("https://") for i in range(4)))
    attempt("Copy list", lambda: (p.click("#copyS"), p.wait_for_function("document.querySelector('#copyS').textContent==='Copied!'"))[0] is None)

    def different():
        a = set(p.evaluate(ASYNC_KEYS)); p.click("#moreArtists"); p.wait_for_timeout(100); done(p)
        c = set(p.evaluate(ASYNC_KEYS)); return c and not (a & c)
    attempt("Show different artists", different)

    def deep():
        p.click("#deepBtn"); p.wait_for_function("!sim.finding() && document.querySelectorAll('#deepList li').length > 0"); return True
    attempt("Find deep cuts", deep)

    def flow():
        p.click("[data-flow=search]"); p.wait_for_timeout(800); return p.locator("[id*=flow]:visible li").count() > 3
    attempt("Make a flowing playlist", flow)

    def refine():
        a = set(p.evaluate(ASYNC_KEYS)); p.fill("#fbTextS", "slower, more guitar"); p.locator("#fbS input[type=checkbox]").first.check()
        p.click("[data-fbgo=new][data-kind=search]"); p.wait_for_timeout(100); done(p)
        c = set(p.evaluate(ASYNC_KEYS)); return c and not (a & c)
    attempt("Feedback: generate a new list", refine)

    def explain():
        p.evaluate("sim.llm()"); p.click("#explain"); p.wait_for_function("document.querySelector('#explainStatus').textContent.includes('written by') || document.querySelector('#explainStatus').textContent.includes('plain')")
        return bool(p.inner_text("#explainSummary"))
    attempt("Explain these picks", explain)

    def dig():
        rows.first.locator(".dig").first.click(); p.wait_for_timeout(100); done(p); return "Based on" in p.inner_text("#seedLine") and p.evaluate("sim.picked().length") == 1
    attempt("Dig from here", dig)

    # Preferences
    p = fresh(); p.evaluate("sim.start({ai:10,net:5})")
    p.click(".settings:visible summary")

    def fan():
        p.uncheck("#skipUnder"); p.fill("#underNum", "12000"); p.press("#underNum", "Tab"); p.click("#find"); done(p)
        sizes = p.evaluate("sim.sizes()"); return sizes and max(sizes) <= 12000
    attempt("Artist size limit is respected", fan)

    def slide(k):
        def go():
            q = fresh(); search(q); q.click(".settings:visible summary")
            q.uncheck(f"#tuneS [aria-label='No preference for {k}']" if q.locator("#tuneS").count() else f".tune[data-kind=search] [aria-label='No preference for {k}']")
            out = []
            for v in ("-100", "100"):
                q.evaluate("([k,v]) => { const e = [...document.querySelectorAll('.tune[data-kind=search] input[type=range]')].find(x => x.dataset.k === k); e.value = v; e.dispatchEvent(new Event('input', {bubbles:true})); }", [{"Energy": "energy", "Mood": "mood", "Sound": "polish", "Era": "era"}[k], v])
                q.wait_for_timeout(400); out.append(q.evaluate("k => sim.axis(k)", {"Energy": "energy", "Mood": "mood", "Sound": "polish", "Era": "era"}[k]))
            return out[1] > out[0]
        return go
    for k in ("Energy", "Mood", "Sound", "Era"):
        attempt(f"{k} slider moves the list the way it says", slide(k))

    def chip():
        q = fresh(); search(q); q.locator(".focusOptions button").first.click(); q.click("#find"); q.wait_for_timeout(100); done(q); return "Emphasis on" in q.inner_text("#seedLine")
    attempt("Quality chips", chip)

    def blends():
        q = fresh(); lists = {}
        for m in ("mid", "balanced", "each"):
            q.evaluate("sim.start({ai:8,net:4}); sim.second()"); q.click(f"[data-blend={m}]"); q.click("#find"); q.wait_for_timeout(100); done(q); lists[m] = q.evaluate(ASYNC_KEYS); q.evaluate("sim.forget()")
        return len({tuple(v) for v in lists.values()}) == 3
    attempt("Blend modes give three different lists", blends)

    def describe():
        q = fresh(); q.evaluate("sim.start({ai:10,net:5}); sim.empty(); sim.words()"); q.click("[data-tab=text]"); q.fill("#desc", "dreamy shoegaze guitars"); q.click("#find"); done(q); return len(q.evaluate(ASYNC_KEYS)) >= 10
    attempt("Description search with an empty library", describe)

    def upload():
        q = fresh(); q.evaluate("sim.start({ai:10,net:5})"); q.click("[data-tab=file]")
        f = Path(tempfile.mkdtemp()) / "demo.wav"; w = wave.open(str(f), "wb"); w.setparams((1, 2, 8000, 0, "NONE", "NONE")); w.writeframes(bytes(160000)); w.close()
        q.set_input_files("#seedFile", str(f)); q.click("#find"); done(q); return len(q.evaluate(ASYNC_KEYS)) >= 10
    attempt("Upload audio", upload)

    def wrongfile():
        q = fresh(); q.click("[data-tab=file]"); f = Path(tempfile.mkdtemp()) / "x.mp3"; f.write_text("not audio"); q.set_input_files("#seedFile", str(f)); q.click("#find")
        q.wait_for_function("document.querySelector('#findStatus').classList.contains('err')"); return "undefined" not in q.inner_text("#findStatus")
    attempt("Broken audio file gives a clear message", wrongfile)

    # Impatient user
    def impatient():
        q = fresh(); q.evaluate("sim.start({ai:80,net:40})"); q.dblclick("#find"); q.wait_for_timeout(300); q.click("[data-view=library]"); q.wait_for_timeout(200); q.click("[data-view=search]")
        done(q); return len(q.evaluate(ASYNC_KEYS)) == 15
    attempt("Double tap and switching tabs mid-search", impatient)

    def views():
        q = fresh()
        for v in ("playlist", "radar", "library", "search"):
            q.click(f"[data-view={v}]")
        q.click("#help"); a = q.locator("#guide").is_visible(); q.locator("#guide button").first.click(); return a and not q.locator("#guide").is_visible()
    attempt("Tabs and How it works", views)

    def server():
        q = fresh(); q.click("#help"); q.locator("#guide summary").click(); q.fill("#cloudURL", "https://a.example/path"); q.click("#cloudForm button"); bad = q.inner_text("#cloudState")
        q.fill("#cloudURL", "https://a.example"); q.click("#cloudForm button"); return "without a path" in bad and "enabled" in q.inner_text("#cloudState")
    attempt("Optional server field", server)

    def lib():
        q = fresh(accept_downloads=True); q.evaluate("sim.start({ai:5,net:3})"); q.click("[data-view=library]"); q.fill("#artists", "Artist 5\nArtist 6"); q.select_option("#perArtist", "5"); q.click("#addArtists")
        q.wait_for_function("sim.size() >= 9"); q.click("#collection summary"); q.fill("#filterLibrary", "Artist 5"); n = q.locator("#savedList li").count()
        with q.expect_download() as d: q.click("#exportLib")
        data = json.loads(Path(d.value.path()).read_text()); return n == 5 and len(data["songs"]) >= 9
    attempt("Library: add artists, filter, export", lib)

    def playlist():
        q = fresh(); q.evaluate("sim.start({ai:5,net:5}); sim.empty()"); q.click("[data-view=playlist]"); q.click("[data-pltab=paste]")
        q.fill("#plPaste", "\n".join(f"Tune {i}-0 - Artist {i}" for i in [*range(80, 110), 950, 951])); q.click("#plFind")
        q.wait_for_function("document.querySelectorAll('#plList li').length >= 10 && !document.querySelector('#plMore').disabled")
        a = q.locator("#plList .a").all_text_contents(); q.click("#plMore")
        q.wait_for_function("t => document.querySelector('#plList .a')?.textContent !== t && !document.querySelector('#plMore').disabled", arg=a[0])
        c = q.locator("#plList .a").all_text_contents()
        own = {f"Artist {i}" for i in range(80, 110)}
        return len(set(a)) == len(a) and not (set(a) & set(c)) and not any(x.split(" · ")[0] in own for x in a + c)
    attempt("Playlist: paste 32 songs (2 missing), then 20 more", playlist)

    def badlink():
        q = fresh(); q.click("[data-view=playlist]"); q.fill("#plLink", "https://example.com/list"); q.click("#plFind"); q.wait_for_function("document.querySelector('#plStatus').classList.contains('err')"); return "isn't a playlist link" in q.inner_text("#plStatus")
    attempt("Playlist: wrong link gives a clear message", badlink)

    def radar():
        q = fresh(); q.click("[data-view=radar]"); q.click("#radarBtn"); return "Like" in q.inner_text("#radarStatus")
    attempt("New releases: empty state", radar)

    def empty():
        q = fresh(); q.click("#find"); return "Type a song" in q.inner_text("#findStatus")
    attempt("Empty search gives a clear message", empty)

    # Older saved data
    def upgrade():
        old = """if (!localStorage.up) { localStorage.up = 1; localStorage["crate.taste"] = JSON.stringify({likes:["x"],passes:[],banned:["drake"],traits:{},liked:{tyler:"Tyler, The Creator"},hidden:[{key:"song|tyler",title:"Song",artist:"Tyler, The Creator"}]});
          localStorage["crate.recentLists"] = JSON.stringify([{kind:"discover",tracks:[{key:"a|earth",artistKey:"earth",artist:"Earth, Wind & Fire",title:"A"}]}]); localStorage["crate.traits"] = "{}"; localStorage["crate.shown"] = '{"drake":2}'; }"""
        q = fresh(before=old); t = json.loads(q.evaluate("localStorage['crate.taste']"))
        return t["liked"] == {"tyler the creator": "Tyler, The Creator"} and t["hidden"][0]["key"] == "song|tyler the creator" and t["banned"] == ["drake"] and t["likes"] == ["x"] and q.evaluate("sim.recentArtists()") == ["earth wind fire"]
    attempt("Saved data from the previous version carries over", upgrade)

    def full():
        q = fresh(before="Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); };"); search(q); return len(q.evaluate(ASYNC_KEYS)) == 15
    attempt("Works when browser storage is full", full)

    def keys():
        q = fresh(); q.evaluate("sim.start({ai:10,net:5})"); q.focus("#find"); q.keyboard.press("Enter"); done(q)
        q.locator("#resultList .moreby").first.focus(); q.keyboard.press("Enter"); return q.locator(".morelist").count() == 1
    attempt("Keyboard only", keys)

    def small():
        q = fresh(viewport={"width": 320, "height": 640}, reduced_motion="reduce"); search(q); return q.evaluate("document.documentElement.scrollWidth <= innerWidth")
    attempt("Small phone width, reduced motion, no sideways scroll", small)

    broken = [r for r in results if not r[1]]
    print(f"{len(results) - len(broken)} of {len(results)} work; page errors: {errors}")
    assert not broken and not errors, (broken, errors)
    b.close()
