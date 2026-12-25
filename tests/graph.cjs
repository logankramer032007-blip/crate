// node tests/graph.cjs <folder of graph files>: graph.js reads what graph/build.py wrote.
"use strict";
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
require("../graph.js");
const dir = process.argv[2], G = globalThis.CrateGraph;
// The app's own name rules, so a change to either side shows up here.
const app = fs.readFileSync(path.join(__dirname, "../app.js"), "utf8");
const line = name => app.split("\n").find(l => l.startsWith(`const ${name} =`));
const primaryArtist = new Function(`${line("norm")}\n${line("artistHead")}\n${line("primaryArtist")}\nreturn primaryArtist;`)();
let asked = [], broken = false;
globalThis.fetch = async url => {
  asked.push(url);
  if (broken) throw Error("offline");
  const file = path.join(dir, path.basename(url));
  return fs.existsSync(file) ? { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(file, "utf8")) } : { ok: false, status: 404 };
};
(async () => {
  broken = true;
  assert.equal((await G.related(["Act 0 0"], primaryArtist)).size, 0, "offline: no links, no crash");
  broken = false;
  asked = [];
  const one = await G.related(["Act 0 0"], primaryArtist);
  assert.ok(one.size > 10, "recovers once back online");
  assert.equal(asked.length, 2, "one lookup downloads the index and a single file");
  await G.related(["Act 0 0"], primaryArtist);
  assert.equal(asked.length, 2, "and nothing the second time");
  assert.equal(G.reason(one.get("act 0 1")), "Has worked with Act 0 0.");
  assert.ok(!one.has("act 0 0"));
  assert.ok(await G.artist(primaryArtist("Beyoncé Ünder feat. Someone")), "accents and features match the builder");
  assert.equal(await G.artist("constructor"), null);
  // Two starting artists: both scenes appear, and nothing scores above a single full link.
  const two = await G.related(["Act 0 0", "Act 1 0"], primaryArtist);
  assert.ok([...two.keys()].some(k => k.startsWith("act 0")) && [...two.keys()].some(k => k.startsWith("act 1")));
  assert.ok([...two.values()].every(x => x.strength <= 1));
  assert.ok(G.nearGenre("style 0", "r b") > 0.3 && G.nearGenre("style 0", "style 5") === 0);
  G.reset("missing/");
  globalThis.fetch = async () => ({ ok: false, status: 404 });
  assert.equal((await G.related(["Act 0 0"], primaryArtist)).size, 0, "no graph published: Crate works as before");
  console.log("Site reads the graph correctly");
})().catch(e => { console.error(e); process.exit(1); });
