import test from 'node:test'
import assert from 'node:assert/strict'
import {librarySearch} from './search.mjs'
const model = 'test-v1'
const songs = new Map([['seed',[1,0]],['intro',[1,0]],['hook',[0,1]]].map(([id,emb])=>[id,{id,model,emb:new Float32Array(emb)}]))
songs.set('unknown',{id:'unknown',emb:[1,0]})
const engine = librarySearch(songs.values(),model)
const seed = {...songs.get('seed'), sections:[
  {start:0,end:10,vector:[1,0],quality:0.25},
  {start:10,end:20,vector:[0,1]}
]}
test('section choice changes results while suppressing self and unknown versions',()=>{
  assert.equal(engine.size,3)
  assert.equal(engine.search(seed)[0].id,'hook')
  assert.deepEqual(engine.search(seed,{section:0,exclude:['hook']}),[{id:'intro',score:1}])
})
test('legacy aggregate works with known provenance and fails closed on bad requests',()=>{
  assert.equal(engine.search(songs.get('seed'))[0].id,'intro')
  assert.throws(()=>engine.search({...seed,model:'wrong'}),TypeError)
  assert.throws(()=>engine.search(seed,{section:2}),RangeError)
  assert.throws(()=>engine.search(seed,{section:0.5}),RangeError)
})
