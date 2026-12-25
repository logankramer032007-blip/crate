"""Run python tests/files.py. Every file in js/ must be loaded by the page and saved for offline use."""

import re
from pathlib import Path

root = Path(__file__).resolve().parents[1]
page = (root / "index.html").read_text()
offline = (root / "sw.js").read_text()
files = sorted(f"js/{p.name}" for p in (root / "js").glob("*.js"))
loaded = re.findall(r'<script defer src="((?:js/\w+|app)\.js)\?v=(\d+)"></script>', page)
names = [name for name, _ in loaded]

assert sorted(names) == ["app.js", *files], "index.html must load each file once"
assert names[0] == "js/tools.js" and names[-1] == "app.js", "tools.js goes first and app.js last"
assert len({version for _, version in loaded}) == 1, "all files need the same ?v= number, or browsers can mix old and new"
assert all(f'"{name}"' in offline for name in names), "sw.js must list each file"
print(f"All {len(names)} files are loaded and saved for offline use")
