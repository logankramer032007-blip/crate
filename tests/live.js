const q = new URLSearchParams(location.search), $ = id => document.getElementById(id);
const songs = (q.get("songs") || "Never Meant American Football").split(";;");
const max = (+q.get("max") || 600) * 1000, block = q.get("block") && new RegExp(q.get("block"));
const [slowRx, slowMs] = (q.get("delay") || "").split(",");
const slow = slowRx ? new RegExp(slowRx) : null;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const say = t => { $("state").textContent = t; };
const report = [];
// One short block per search. &full=1 prints everything recorded.
const show = () => { $("out").textContent = report.map((r) => q.has("full") ? JSON.stringify(r) : [
  `## ${[].concat(r.song).join(" + ")} -> ${r.picked}`, `first ${r.first}s (${r.firstN}) | ten ${r.ten}s | ready ${r.ready}s | done ${r.done}s | silence ${r.longestSilence}s${r.timeout ? " | TIMEOUT" : ""}`,
  `heard ${r.ai["clap/audio"]?.n} x ${r.ai["clap/audio"]?.mid}ms | MB ${Math.round(Object.values(r.files).reduce((a, b) => a + b, 0))} | ` + Object.entries(r.hosts).map(([h, c]) => `${h.replace(/^(www|api|cdn[a-z]*-preview|audio-ssl|labs\.api|query)\./, "")} ${c.n}${c.bad ? `(${c.bad} failed)` : ""}`).join(", "),
  r.errors.length ? "errors: " + r.errors.join("; ").slice(0, 200) : "", r.clips ? "clips " + JSON.stringify(r.clips) : "", `reads: ${r.reads || ""}`, `likeness: ${r.sims || ""}`,
  "early: " + (r.firstPicks || []).join(", "), ...(r.picks || []).map((p, i) => `${i + 1}. ${p.a} - ${p.t} [${(p.i || "").replace(/New to you · /, "")}]${q.has("why") ? " " + p.w : ""}`)].filter(Boolean).join("\n")).join("\n\n"); };
const DBS = ["crate", "crate-playlists", "crate-clap-q8-v1"];

async function wipe(all) {
  localStorage.clear();
  await Promise.all(DBS.map(n => new Promise(r => { const d = indexedDB.deleteDatabase(n); d.onsuccess = d.onerror = d.onblocked = r; })));
  if (all) for (const k of await caches.keys()) await caches.delete(k);
}
let run;
function open() {
  return new Promise((resolve, reject) => {
    const f = $("f"), t = performance.now();
    f.onload = async () => {
      const w = f.contentWindow;
      for (let i = 0; i < 100 && !w.document.querySelector(".tune input"); i++) await sleep(50);
      if (!w.document.querySelector("#libSearch")) return reject(new Error("Crate did not open: " + w.document.title));
      patch(w); resolve({ w, ms: Math.round(performance.now() - t) });
    };
    f.src = (q.get("app") || "../") + "index.html";
  });
}
function patch(w) {
  // The same "random" numbers every run, so two versions can be compared fairly.
  let seed = 7; w.Math.random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const W = w.Worker;
  w.Worker = class extends W {
    constructor(u, o) {
      super(u, o); const asked = new Map(), kind = String(u).includes("llm") ? "llm" : "clap";
      const post = this.postMessage.bind(this);
      this.postMessage = (m, tr) => { 
        // &clips=1: also hear the first clip alone, to learn how much the second one changes the match.
        if (q.has("clips") && m.type === "audio" && m.chunks.length === 2) { asked.set("one" + m.id, ["one-clip", performance.now()]); post({ id: "one" + m.id, type: "audio", chunks: [m.chunks[0].slice()] }); }
        asked.set(m.id, [m.type, performance.now()]); post(m, tr || []); };
      this.addEventListener("message", ({ data }) => {
        if (data.type === "progress") { run.files[kind + ":" + data.file] = +(data.total / 1e6).toFixed(1); return; }
        const a = asked.get(data.id); if (!a) return; asked.delete(data.id);
        (run.ai[kind + "/" + a[0]] ||= []).push(Math.round(performance.now() - a[1]));
        if (data.ok && q.has("clips") && data.embedding?.length === 512) (run.emb ||= {})[data.id] = data.embedding;
        if (!data.ok) run.errors.push(kind + ": " + data.error);
      });
    }
  };
  const get = w.fetch.bind(w);
  const count = (u, t0, ok) => {
    const h = new URL(u, w.location).hostname, c = run.hosts[h] ||= { n: 0, bad: 0, ms: 0 };
    c.n++; if (!ok) c.bad++; c.ms = Math.round(c.ms + performance.now() - t0);
  };
  w.fetch = async (input, init) => {
    const u = String(input?.url || input), t0 = performance.now();
    if (slow?.test(u)) await sleep(+slowMs);
    if (block?.test(u)) { count(u, t0, false); throw new TypeError("blocked by test"); }
    try { const r = await get(input, init); count(u, t0, r.ok); return r; } catch (e) { count(u, t0, false); throw e; }
  };
  const append = w.document.head.append.bind(w.document.head);
  w.document.head.append = el => { // JSONP requests
    if (el?.tagName !== "SCRIPT" || !el.src) return append(el);
    const u = el.src, t0 = performance.now();
    el.addEventListener("load", () => count(u, t0, true)); el.addEventListener("error", () => count(u, t0, false));
    if (block?.test(u)) return setTimeout(() => el.dispatchEvent(new w.Event("error")));
    if (slow?.test(u)) return setTimeout(() => append(el), +slowMs);
    append(el);
  };
}
const picksOf = d => [...d.querySelectorAll("#resultList > li")].map(li => ({
  a: li.querySelector(".dartist strong")?.textContent, t: li.querySelector(".dtitle")?.textContent,
  i: li.querySelector(".dfit")?.textContent.replace(/^ · /, ""), w: li.querySelector(".why:not(.hidden)")?.textContent || "" }));
const stage = m => m.replace(/".*?"/g, "…").replace(/listening to .*/i, "listening").replace(/\(\d+.*?\)/g, "").replace(/(like|by|from|play|for|Reading) [^…(]*?(?=…|$)/, "$1 ").slice(0, 60).trim();

async function choose(w, song) {
  const d = w.document, box = d.querySelector("#libSearch");
  box.focus(); box.value = song; box.dispatchEvent(new w.Event("input", { bubbles: true }));
  const t = performance.now();
  for (;;) {
    await sleep(60);
    const o = d.querySelector("#suggest:not(.hidden) li[role=option]");
    if (o) { run.suggest = Math.round(performance.now() - t); await sleep(900);
      const best = d.querySelector("#suggest li[role=option]"); run.picked = best.textContent.slice(0, 70);
      best.dispatchEvent(new w.MouseEvent("mousedown", { bubbles: true, cancelable: true })); best.click(); return; }
    if (performance.now() - t > 20000) throw new Error("no suggestions");
  }
}
async function measure(w, song) {
  const d = w.document, st = d.querySelector("#findStatus");
  await (async () => { for (const s of [].concat(song)) await choose(w, s); })();
  const t0 = performance.now(), at = () => +((performance.now() - t0) / 1000).toFixed(1);
  let last = "", since = 0, prev = "", quiet = performance.now(), worst = 0;
  if (Array.isArray(song)) { while (d.querySelector("#picked .loading, #stopPick:not(.hidden)")) await sleep(100); d.querySelector("#find").click(); }
  run.stages = {};
  for (;;) {
    await sleep(50);
    const m = st.textContent, s = stage(m), bar = d.querySelector("#modelText")?.textContent || "";
    if (m + bar !== prev) { worst = Math.max(worst, performance.now() - quiet); quiet = performance.now(); prev = m + bar; }
    if (s !== last) { if (last) run.stages[last] = +((run.stages[last] || 0) + at() - since).toFixed(1); last = s; since = at(); }
    const n = d.querySelectorAll("#resultList > li").length;
    if (n && run.first == null && !d.querySelector("#results").classList.contains("hidden")) { run.first = at(); run.firstN = n; run.firstPicks = picksOf(d).map(p => p.a); }
    if (n >= 10 && run.ten == null) run.ten = at();
    if (n && run.ready == null && /ready|new to you/.test(m)) run.ready = at();
    say(`${[].concat(song).join(" + ")}: ${at()}s, ${n} picks. ${m}`);
    const busy = !d.querySelector("#cancelFind").classList.contains("hidden") || !!d.querySelector("#picked .loading");
    if (!busy && at() > 2 && (n || st.classList.contains("err"))) break;
    if (performance.now() - t0 > max) { run.timeout = true; break; }
  }
  run.done = at(); run.last = last; run.longestSilence = +(worst / 1000).toFixed(1); run.status = st.textContent.slice(0, 160);
  run.picks = picksOf(d); run.reads = d.querySelector("#breakdowns .keys")?.textContent.replace("Crate matches on: ", "");
  if (run.emb) { run.clips = compareClips(run.emb); delete run.emb; }
  if (q.has("stats")) await addStats(w);
}
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
function compareClips(emb) {
  const ids = Object.keys(emb).filter((k) => !k.startsWith("one") && emb["one" + k]), seed = emb[ids.shift()];
  const a = ids.map((k) => dot(seed, emb["one" + k])), b = ids.map((k) => dot(seed, emb[k]));
  const mean = (x) => x.reduce((p, c) => p + c, 0) / x.length, ma = mean(a), mb = mean(b);
  const cov = mean(a.map((x, i) => (x - ma) * (b[i] - mb))), sd = (x, m) => Math.sqrt(mean(x.map((v) => (v - m) ** 2)));
  const top = (x) => new Set(x.map((v, i) => [v, i]).sort((p, c) => c[0] - p[0]).slice(0, 15).map(([, i]) => i)), ta = top(a), tb = top(b);
  return { n: ids.length, agree: +(cov / sd(a, ma) / sd(b, mb)).toFixed(3), top15: [...ta].filter((i) => tb.has(i)).length, same: +mean(ids.map((k) => dot(emb[k], emb["one" + k]))).toFixed(3) };
}
// &stats=1: how music in general scores on each quality, summed over every song heard in these searches.
const stats = { n: 0, sum: null, sq: null, seen: new Set() };
async function addStats(w) {
  const raw = await (await fetch((q.get("app") || "../") + "phone-traits.json")).json();
  const vecs = raw.vecs.map((s) => new Float32Array(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)).buffer));
  const list = await new Promise((r) => { const o = indexedDB.open("crate"); o.onsuccess = () => { const g = o.result.transaction("songs").objectStore("songs").getAll(); g.onsuccess = () => { o.result.close(); r(g.result); }; }; });
  // How close each source's artists sound to the song, on average.
  const seed = list.find((s) => !s.discovered && s.twoClips), by = {};
  if (seed) for (const s of list) if (s.discovered) { const b = by[s.foundVia] ||= [0, 0]; b[0]++; b[1] += dot(seed.emb, s.emb); }
  run.sims = Object.entries(by).map(([k, [n, x]]) => `${k} ${n}x${(x / n).toFixed(2)}`).join(", ");
  stats.sum ||= vecs.map(() => 0); stats.sq ||= vecs.map(() => 0);
  for (const s of list) { if (stats.seen.has(s.id)) continue; stats.seen.add(s.id); stats.n++; vecs.forEach((v, i) => { const x = dot(v, s.emb); stats.sum[i] += x; stats.sq[i] += x * x; }); }
  $("stats").textContent = JSON.stringify({ n: stats.n, m: stats.sum.map((x) => +(x / stats.n).toFixed(4)), sd: stats.sum.map((x, i) => +Math.sqrt(stats.sq[i] / stats.n - (x / stats.n) ** 2).toFixed(4)) });
}
try {
  if (/^\/crate\//.test(location.pathname) && location.hostname.endsWith("github.io")) throw new Error("Not on the live site: this test clears saved data.");
  await wipe(q.has("fresh"));
  const list = q.has("blend") ? [songs] : songs;
  for (const [i, song] of list.entries()) {
    run = { song, ai: {}, files: {}, hosts: {}, errors: [] };
    if (i && !q.has("keep")) { $("f").onload = null; $("f").src = "about:blank"; await sleep(300); await wipe(false); }
    try { const { w, ms } = await open(); run.open = ms; await measure(w, song); } catch (e) { run.errors.push(e.message); }
    for (const k in run.ai) { const v = run.ai[k].sort((a, b) => a - b); run.ai[k] = { n: v.length, mid: v[v.length >> 1], sum: v.reduce((a, b) => a + b, 0) }; }
    run.cores = navigator.hardwareConcurrency; run.gpu = !!navigator.gpu;
    report.push(run); show();
  }
  $("f").onload = null; $("f").src = "about:blank"; await sleep(300); say("FINISHED-ALL");
} catch (e) { say("FAILED " + e.message); }
