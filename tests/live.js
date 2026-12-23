const q = new URLSearchParams(location.search), $ = id => document.getElementById(id);
const songs = (q.get("songs") || "Never Meant American Football").split(";;");
const max = (+q.get("max") || 600) * 1000, block = q.get("block") && new RegExp(q.get("block"));
const [slowRx, slowMs] = (q.get("delay") || "").split(",");
const slow = slowRx ? new RegExp(slowRx) : null;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const say = t => { $("state").textContent = t; };
const report = [];
const show = () => { $("out").textContent = report.map(r => JSON.stringify(r)).join("\n"); };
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
      this.postMessage = (m, tr) => { asked.set(m.id, [m.type, performance.now()]); post(m, tr || []); };
      this.addEventListener("message", ({ data }) => {
        if (data.type === "progress") { run.files[kind + ":" + data.file] = +(data.total / 1e6).toFixed(1); return; }
        const a = asked.get(data.id); if (!a) return; asked.delete(data.id);
        (run.ai[kind + "/" + a[0]] ||= []).push(Math.round(performance.now() - a[1]));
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
    say(`${[].concat(song).join(" + ")}: ${at()}s, ${n} picks. ${m}`);
    const busy = !d.querySelector("#cancelFind").classList.contains("hidden") || !!d.querySelector("#picked .loading");
    if (!busy && at() > 2 && (n || st.classList.contains("err"))) break;
    if (performance.now() - t0 > max) { run.timeout = true; break; }
  }
  run.done = at(); run.last = last; run.longestSilence = +(worst / 1000).toFixed(1); run.status = st.textContent.slice(0, 160);
  run.picks = picksOf(d);
}
try {
  if (/^\/crate\//.test(location.pathname) && location.hostname.endsWith("github.io")) throw new Error("Not on the live site: this test clears saved data.");
  await wipe(q.has("fresh"));
  const list = q.has("blend") ? [songs] : songs;
  for (const [i, song] of list.entries()) {
    run = { song, ai: {}, files: {}, hosts: {}, errors: [] };
    if (i && !q.has("keep")) { $("f").src = "about:blank"; await sleep(300); await wipe(false); }
    try { const { w, ms } = await open(); run.open = ms; await measure(w, song); } catch (e) { run.errors.push(e.message); }
    for (const k in run.ai) { const v = run.ai[k].sort((a, b) => a - b); run.ai[k] = { n: v.length, mid: v[v.length >> 1], sum: v.reduce((a, b) => a + b, 0) }; }
    run.cores = navigator.hardwareConcurrency; run.gpu = !!navigator.gpu;
    report.push(run); show();
  }
  say("DONE");
} catch (e) { say("FAILED " + e.message); }
