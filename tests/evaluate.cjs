// node tests/evaluate.cjs [local-export.json]
// Offline replay on the same explicitly rated candidates. The baseline is
// the logged pre-adaptation score. Neither arm gets to choose its candidates.
// Selective exposure and rating behavior limit what replay can establish.
"use strict";
const fs = require("node:fs");
const assert = require("node:assert/strict");
require("../learning.js");

function synthetic(seed, contextual) {
  const rand = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;
  const events = [];
  for (let session = 1; session <= 32; session++) {
    const target = session % 2 ? [1,0] : [0,1];
    const candidates = Array.from({length: 10}, (_, i) => {
      const x = Array.from({length: 11}, rand);
      const base = .6*x[0] + .25*x[9] + .15*x[10];
      // Opposite mood preferences across contexts, plus a shared vocal cue.
      // The control listener has no preference beyond baseline and noise.
      const preference = contextual ? (target[0] - target[1])*.55*x[1] + .22*x[4] : 0;
      const y = base + preference + .28*rand() > 0 ? 1 : -1;
      const id = String(session*10 + i);
      return {session: String(session), target, id, artist: id, base, x, y};
    });
    candidates.sort((a,b) => b.base - a.base).forEach((e,i) => {
      events.push({...e, position:i+1, at:1700000000000 + session*86400000 + i*30000});
    });
  }
  return events;
}

function metrics(ranked) {
  const k = Math.min(5, ranked.length);
  const likes = ranked.map(e => Number(e.y > 0));
  const count = xs => xs.reduce((a,b) => a+b, 0);
  const top = likes.slice(0,k);
  const dcg = xs => count(xs.map((v,i) => v / Math.log2(i+2)));
  return {
    "P@5": count(top)/k, "Recall@5": count(top)/count(likes),
    "NDCG@5": dcg(top)/dcg(Array(Math.min(k,count(likes))).fill(1)),
    MRR: 1/(likes.indexOf(1)+1), "Top-5 hit": Number(top.includes(1)),
  };
}

function replay(events) {
  const sessions = new Map();
  for (const e of events) {
    if (!sessions.has(e.session)) sessions.set(e.session, []);
    sessions.get(e.session).push(e);
  }
  // Walk forward through the final third. Update only after ratings arrive,
  // excluding even earlier ratings from the same list and all future events.
  const heldOut = [...sessions.values()].slice(Math.floor(sessions.size * 2/3));
  const results = [];
  for (const group of heldOut) {
    const rated = group.filter(e => Math.abs(e.y) === 1);
    if (!rated.some(e => e.y === 1) || !rated.some(e => e.y === -1)) continue;
    const {at,session,target} = group[0];
    const history = events.filter(e => e.at < at && e.session !== session);
    if (!history.length) continue;
    const model = globalThis.CrateLearning.train(history,target,at);
    const scored = rated.map(e => {
      const adjusted = e.base + model.score(e.x);
      assert.ok(Number.isFinite(adjusted));
      return {...e, adjusted};
    });
    const rank = key => metrics([...scored].sort((a,b) => b[key]-a[key] || a.position-b.position));
    results.push({baseline:rank("base"), adaptive:rank("adjusted")});
  }
  return results;
}

function report(label, rows) {
  console.log(label, "•", rows.length, "held-out lists with both likes and dislikes");
  if (!rows.length) return console.log("Insufficient rated history for a comparison.");
  const means = {};
  for (const arm of ["baseline","adaptive"]) {
    means[arm] = {};
    for (const key of Object.keys(rows[0][arm])) {
      means[arm][key] = +(rows.reduce((s,r) => s+r[arm][key],0)/rows.length).toFixed(4);
    }
  }
  console.table(means);
}

console.log("Rated items only. K is capped at the number rated. Scores average equally across lists.");
if (process.argv[2]) {
  const {events} = JSON.parse(fs.readFileSync(process.argv[2],"utf8"));
  assert.ok(Array.isArray(events), "Expected a Crate export containing events");
  for (const e of events) {
    assert.ok(e && e.session != null && [e.at,e.y,e.position,e.base].every(Number.isFinite)
      && Math.abs(e.y) <= 1 && Array.isArray(e.x) && e.x.length === 11 && e.x.every(Number.isFinite)
      && Array.isArray(e.target) && e.target.length && e.target.every(Number.isFinite),
    "Unexpected event format");
  }
  report("Local replay (observational)", replay(events.sort((a,b) => a.at-b.at)));
} else {
  for (const contextual of [true,false]) {
    const runs = Array.from({length:12}, (_,i) => replay(synthetic(7129 + 7919*i, contextual)));
    report(contextual ? "Synthetic contextual preferences" : "Synthetic baseline-only control",runs.flat());
  }
}
