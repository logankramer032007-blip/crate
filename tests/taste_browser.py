"""Run python tests/taste_browser.py. Clicks through the blind taste test with invented songs."""

import json
import shutil
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

page_file = Path(__file__).resolve().parents[1] / "scorecard/taste.html"
song = lambda i: {"id": str(i), "title": f"Song {i} with quite a long title", "artist": f"Artist {i}"}
tests = [{"song": song(900 + n), "lists": [[song(n * 10 + i) for i in range(5)], [song(n * 10 + 5 + i) for i in range(5)]], "k": n % 2} for n in range(8)]
lists = {"versions": ["Today's Crate", "Sound only"], "tests": tests}

with sync_playwright() as pw:
    b = pw.chromium.launch(executable_path=shutil.which("chromium"))
    for width in (1000, 390):
        page = b.new_page(viewport={"width": width, "height": 900})
        errors, asked = [], []
        page.on("pageerror", lambda e: errors.append(str(e)))

        def route(r):
            u = r.request.url
            if "api.deezer.com" in u:
                asked.append(u)
                return r.fulfill(content_type="text/javascript", body=u.split("callback=")[1] + '({"preview":"http://localhost:3000/a.mp3"})')
            if u.endswith("taste-lists.json"):
                return r.fulfill(json=lists)
            return r.fulfill(path=page_file) if u.endswith("taste.html") else r.fulfill(status=404)

        page.route("**/*", route)
        page.goto("http://localhost:3000/taste.html")
        page.get_by_text("1 of 8").wait_for()
        assert "Today's Crate" not in page.inner_text("body") and "Sound only" not in page.inner_text("body")  # blind
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        if len(sys.argv) > 1:
            page.screenshot(path=f"{sys.argv[1]}-{width}.png")
        page.locator(".list .play").first.click()
        page.wait_for_timeout(200)
        assert "/track/0?" in asked[0]
        page.locator(".know input").first.check()
        # Always choose the first version, whichever side it's on. A reload midway keeps the votes.
        for n in range(8):
            if n == 3:
                page.reload()
            page.get_by_text(f"{n + 1} of 8").wait_for()
            page.get_by_role("button", name=f"List {'AB'[n % 2]} is better").click()
        page.get_by_text("You preferred \"Today's Crate\".").wait_for()
        got = json.loads(page.input_value("textarea"))
        assert got["wins"] == [8, 0] and got["known"] == [1, 0] and got["shown"] == [40, 40] and got["votes"] == "0" * 8, got
        assert "unlikely to be luck" in page.inner_text("body")
        if len(sys.argv) > 1:
            page.screenshot(path=f"{sys.argv[1]}-{width}-end.png")
        assert not errors, errors
        page.close()
    b.close()
print("Taste test page passed")
