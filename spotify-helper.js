// Crate's playlist helper (runs on Cloudflare Workers, free plan; deployed as "crate-spotify").
// Browsers can't read Spotify or Apple Music pages directly, so Crate asks this helper instead:
//   GET /?url=<Spotify or Apple Music playlist/album link>  ->  { name, tracks: [{ title, artist }] }
// It reads the public pages and returns only song titles and artist names. Nothing is stored.
// To change it: Cloudflare dashboard > Workers & Pages > crate-spotify > Edit code, paste this, Deploy.
const ALLOWED_ORIGINS = ["https://logankramer032007-blip.github.io", "http://localhost:8000"];
function cors(req) {
  const origin = req.headers.get("Origin") || "";
  return { "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0], "Access-Control-Allow-Methods": "GET, OPTIONS", Vary: "Origin" };
}
const reply = (req, body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=600", ...cors(req) } });
const UA = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36", "Accept-Language": "en-US,en" };

// Apple Music public pages carry their song list in a JSON block; pull out each song's title and artist.
async function appleMusic(req, link) {
  if (/music\.apple\.com\/(?:[a-z]{2}\/)?library\//i.test(link)) return reply(req, { error: "That's a private library link, which only you can open. In Apple Music, open the playlist and choose ⋯ › Share Playlist › Copy Link, then paste that link instead." }, 400);
  const m = link.match(/https?:\/\/music\.apple\.com\/[^\s"'<>]*\/(playlist|album)\/[^\s"'<>?#]+/i);
  if (!m) return reply(req, { error: "That isn't an Apple Music playlist or album link." }, 400);
  let res;
  try { res = await fetch(m[0], { headers: UA, cf: { cacheTtl: 600, cacheEverything: true } }); } catch { return reply(req, { error: "Couldn't reach Apple Music." }, 502); }
  if (res.status === 404) return reply(req, { error: "Apple Music couldn't find that playlist. Make sure it's shared publicly." }, 404);
  if (!res.ok) return reply(req, { error: `Apple Music answered with an error (${res.status}).` }, 502);
  const html = await res.text();
  const block = html.match(/<script[^>]*id="serialized-server-data"[^>]*>([\s\S]*?)<\/script>/);
  if (!block) return reply(req, { error: "Apple Music's page has changed, so the songs couldn't be read." }, 502);
  let data;
  try { data = JSON.parse(block[1]); } catch { return reply(req, { error: "Apple Music's page has changed, so the songs couldn't be read." }, 502); }
  const tracks = [], seen = new Set();
  const walk = (o) => {
    if (!o || typeof o !== "object") return;
    if (Array.isArray(o)) { for (const x of o) walk(x); return; }
    if (o.contentDescriptor && o.contentDescriptor.kind === "song" && o.title) {
      const artist = ((o.subtitleLinks || [])[0] || {}).title || o.artistName || "";
      const k = o.title + "|" + artist;
      if (!seen.has(k)) { seen.add(k); tracks.push({ title: o.title, artist: artist.split(/,| & /)[0].trim() }); }
    }
    for (const k in o) walk(o[k]);
  };
  walk(data);
  const name = ((html.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "Apple Music playlist").replace(/^‎/, "").split(" - ")[0].trim();
  return reply(req, { name, kind: m[1], tracks });
}

export default {
  async fetch(req) {
    if (req.method === "OPTIONS") return new Response(null, { headers: cors(req) });
    let link = new URL(req.url).searchParams.get("url") || "";
    if (/music\.apple\.com/i.test(link)) return appleMusic(req, link);
    // Short share links (spotify.link/..., spoti.fi/...) lead to the real playlist address.
    if (/^https?:\/\/(spotify\.link|spoti\.fi)\/\w+/i.test(link)) {
      try { const r = await fetch(link, { redirect: "follow" }); link = r.url + " " + (await r.text()).slice(0, 20000); } catch {}
    }
    const m = link.match(/open\.spotify\.com\/(?:intl-[a-z]+\/)?(?:embed\/)?(?:user\/[^/\s]+\/)?(playlist|album)\/([A-Za-z0-9]{22})/) || link.match(/spotify:(playlist|album):([A-Za-z0-9]{22})/);
    if (!m) return reply(req, { error: "That isn't a Spotify or Apple Music playlist or album link." }, 400);
    const [, kind, id] = m;
    let res;
    try { res = await fetch(`https://open.spotify.com/embed/${kind}/${id}`, { headers: UA, cf: { cacheTtl: 600, cacheEverything: true } }); } catch { return reply(req, { error: "Couldn't reach Spotify." }, 502); }
    if (res.status === 404) return reply(req, { error: "Spotify couldn't find that playlist. Make sure it's public." }, 404);
    if (!res.ok) return reply(req, { error: `Spotify answered with an error (${res.status}).` }, 502);
    const html = await res.text();
    const data = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
    if (!data) return reply(req, { error: "Spotify's page has changed, so the songs couldn't be read." }, 502);
    let entity;
    try { entity = JSON.parse(data[1])?.props?.pageProps?.state?.data?.entity; } catch {}
    const list = entity?.trackList;
    if (!Array.isArray(list)) return reply(req, { error: "Spotify's page has changed, so the songs couldn't be read." }, 502);
    return reply(req, { name: entity.name || entity.title || "Spotify playlist", kind, tracks: list.filter((t) => t && t.title).map((t) => ({ title: t.title, artist: (t.subtitle || "").split(",")[0].trim() })) });
  },
};
