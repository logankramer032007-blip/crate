// Crate's Spotify helper (runs on Cloudflare Workers, free plan).
// Browsers aren't allowed to read Spotify pages directly, so Crate asks this helper instead:
//   GET /?url=<Spotify playlist or album link>  ->  { name, tracks: [{ title, artist }] }
// It reads the public embed player page (the one websites use to show a playlist) and returns
// only the song titles and artist names. Nothing is stored.

const ALLOWED_ORIGINS = [
  "https://logankramer032007-blip.github.io",
  "http://localhost:8000",
];

function cors(req) {
  const origin = req.headers.get("Origin") || "";
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    Vary: "Origin",
  };
}
const reply = (req, body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=600", ...cors(req) } });

export default {
  async fetch(req) {
    if (req.method === "OPTIONS") return new Response(null, { headers: cors(req) });
    let link = new URL(req.url).searchParams.get("url") || "";
    // Short share links (spotify.link/…, spoti.fi/…) redirect to the real playlist address.
    if (/^https?:\/\/(spotify\.link|spoti\.fi)\/\w+/i.test(link)) {
      try { const r = await fetch(link, { redirect: "follow" }); link = r.url + " " + (await r.text()).slice(0, 20000); } catch {}
    }
    const m = link.match(/open\.spotify\.com\/(?:intl-[a-z]+\/)?(?:embed\/)?(?:user\/[^/\s]+\/)?(playlist|album)\/([A-Za-z0-9]{22})/) ||
      link.match(/spotify:(playlist|album):([A-Za-z0-9]{22})/);
    if (!m) return reply(req, { error: "That isn't a Spotify playlist or album link." }, 400);
    const [, kind, id] = m;

    let res;
    try {
      res = await fetch(`https://open.spotify.com/embed/${kind}/${id}`, {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36", "Accept-Language": "en-US,en" },
        cf: { cacheTtl: 600, cacheEverything: true },
      });
    } catch {
      return reply(req, { error: "Couldn't reach Spotify." }, 502);
    }
    if (res.status === 404) return reply(req, { error: "Spotify couldn't find that playlist. Make sure it's public." }, 404);
    if (!res.ok) return reply(req, { error: `Spotify answered with an error (${res.status}).` }, 502);

    const html = await res.text();
    const data = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
    if (!data) return reply(req, { error: "Spotify's page has changed, so the songs couldn't be read." }, 502);
    let entity;
    try { entity = JSON.parse(data[1])?.props?.pageProps?.state?.data?.entity; } catch {}
    const list = entity?.trackList;
    if (!Array.isArray(list)) return reply(req, { error: "Spotify's page has changed, so the songs couldn't be read." }, 502);

    return reply(req, {
      name: entity.name || entity.title || "Spotify playlist",
      kind,
      tracks: list.filter((t) => t && t.title).map((t) => ({ title: t.title, artist: (t.subtitle || "").split(",")[0].trim() })),
    });
  },
};
