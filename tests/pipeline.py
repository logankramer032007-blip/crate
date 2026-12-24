"""Search pipeline against simulated services: slow, failing and empty ones. Fake data; measures behaviour, not taste."""
import json
from playwright.sync_api import sync_playwright
from sim import launch, opener

JS = "async (o) => { const t = performance.now(); sim.start(o); document.querySelector('#find').click(); let first = null; for (;;) { await new Promise(r => setTimeout(r, 20)); const n = document.querySelectorAll('#resultList > li').length; if (n && first == null) first = performance.now() - t; const st = sim.state(); if (!sim.finding() || (st && !st.early && n)) break; if (performance.now() - t > (o.max || 60000)) return {timeout:true, status:document.querySelector('#findStatus').textContent}; } return {first, full: performance.now() - t, n: sim.keys().length, unique: new Set(sim.keys()).size, heard: simlog.heard.length, llm: simlog.llm, status: document.querySelector('#findStatus').textContent}; }"

with sync_playwright() as pw:
    b = launch(pw)
    errors = []
    fresh = opener(b, errors)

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
