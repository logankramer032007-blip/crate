"use strict";
const assert = require("node:assert/strict");
require("../learning.js");
const {train} = globalThis.CrateLearning;
const now = 1700000000000;
const context = [1,0];
const f = (mood,production=0) => [0,mood,0,0,0,0,production,0,0,0,0];
const event = (i,y,mood,extra={}) => ({
  target:context, id:String(i), artist:"artist"+i, session:Math.floor(i/2),
  base:0, position:i%2+1, at:now-5000+i, x:f(mood), y,...extra
});
const fit = (events,query=context) => train(events,query,now);
const rows = Array.from({length:64},(_,i) => event(i,i%2?-1:1,i%2?-1:1));
const model = fit(rows);
assert.equal(fit([]).score(f(1)),0);
assert.equal(fit(rows,[0,1]).count,0);
assert.equal(fit(rows,[0,1]).score(f(1)),0);
assert.equal(model.metrics.pairs,32);
assert.equal(model.metrics.sessions,24);
assert.ok(model.metrics.adaptiveLoss < model.metrics.baselineLoss);
assert.ok(model.score(f(1)) > model.score(f(-1)));
assert.equal(model.score(f(1)), fit([...rows].reverse()).score(f(1)));
assert.ok(model.confidence > train(rows,context,now+90*86400000).confidence);
assert.ok(model.confidence > fit(rows.map(e => ({...e,artist:"one"}))).confidence);
assert.ok(model.confidence > fit(rows.map(e => ({...e,y:.1}))).confidence);
assert.equal(fit(rows.map((e,i) => ({...e,session:i}))).metrics.pairs,0);
assert.equal(fit([...rows,...rows]).count,rows.length);
assert.deepEqual(fit([...rows,event(1,.2,1,{at:now})]).weights,model.weights);
assert.ok(fit([rows[0],event(0,-1,1,{at:now})]).score(f(1))<0);
assert.equal(fit([null,{},event(1,NaN,1),event(2,1,Infinity),event(3,1,1,{target:[1]})]).count,0);
assert.equal(model.score([NaN]),0);
assert.ok(Math.abs(model.score(Array(11).fill(999)))<=.45);
assert.equal(fit(Array.from({length:900},(_,i)=>event(i,1,1))).count,600);

const combos = Array.from({length:80},(_,i) => {
  const a = i%2?1:-1, b = i%4<2?1:-1;
  return event(i,a*b,a,{x:f(a,b)});
});
assert.ok(fit(combos.slice(0,8)).interactions.every(c => !c.weight));
assert.ok(fit(combos).interactions[0].weight > 0);
assert.ok(fit(combos).score(f(1,1))>fit(combos).score(f(1,-1)));

// Repeated reversals hurt the online challenger. Disable its contribution
// until fresh ratings restore out-of-session predictive value.
const changes = rows.map((e,i) => ({...e,x:f(1),session:i}));
const failed = fit(changes);
assert.ok(failed.rollback);
assert.equal(failed.score(f(1)),0);
assert.ok(!fit([...changes,...rows.map((e,i) => ({...e,session:100+e.session,id:"new"+i,at:e.at+100}))]).rollback);
console.log("Adaptive scorer context, decay, reversals, confidence, interactions and rollback passed");

// Consistently correct base ordering needs no additional movement.
const settled = fit(rows.map(e => ({...e,base:e.y})));
assert.equal(settled.score(f(1)),0);
