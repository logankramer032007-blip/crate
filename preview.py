"""Run python preview.py to serve Crate and its same-origin playlist endpoint."""

import json
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parent
HELPER = "https://crate-spotify.logankramer032007.workers.dev/"
FILES = {
    "index.html": "text/html; charset=utf-8",
    "app.js": "application/javascript",
    **{f"js/{p.name}": "application/javascript" for p in (ROOT / "js").glob("*.js")},
    "worker.js": "application/javascript",
    "llm-worker.js": "application/javascript",
    "design.css": "text/css",
    "fallback.svg": "image/svg+xml",
    "sleeve.webp": "image/webp",
    "library.json": "application/json",
}


def playlist(link):
    # Only forward public catalog URLs to the existing Crate helper.
    if not re.fullmatch(
        r"https://(?:music\.apple\.com/(?:[a-zA-Z]{2}/)?(?:album|playlist)/"
        r"|open\.spotify\.com/|spotify\.link/|spoti\.fi/)[^\s\\]+",
        link,
        re.I,
    ):
        return 400, {"error": "Paste a public Apple Music or Spotify share link."}
    req = Request(
        HELPER + "?" + urlencode({"url": link}), headers={"User-Agent": "Crate/1.0"}
    )
    try:
        try:
            response = urlopen(req, timeout=18)
        except HTTPError as err:
            response = err
        with response:
            data = json.load(response)
            if isinstance(data, dict) and ("tracks" in data or "error" in data):
                return response.status, data
    except (OSError, ValueError):
        pass
    return 502, {
        "error": "The playlist service is unavailable. Retry or upload a playlist file."
    }


class Preview(BaseHTTPRequestHandler):
    def log_message(self, *args):
        # Do not log shared playlist URLs.
        pass

    def do_GET(self):
        url = urlsplit(self.path)
        name = url.path.removeprefix("/") or "index.html"
        status = 200
        if name == "api/playlist":
            link = parse_qs(url.query).get("url", [""])[0]
            status, data = playlist(link)
            mime = "application/json"
            body = json.dumps(data).encode()
        elif name in FILES:
            body = (ROOT / name).read_bytes()
            mime = FILES[name]
            if name == "index.html":
                body = body.replace(
                    b"<head>",
                    b'<head><meta name="crate-playlist-api" content="/api/playlist">',
                )
        else:
            return self.send_error(404)
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header(
            "Cache-Control", "no-store" if name == "api/playlist" else "no-cache"
        )
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    do_HEAD = do_GET


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 3000), Preview).serve_forever()
