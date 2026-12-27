import {spawnSync} from 'node:child_process'
import {readdirSync,readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {fileURLToPath} from 'node:url'
process.chdir(fileURLToPath(new URL('../',import.meta.url)))
const roles=["lead","audio","catalog","graph","ranking","taste","performance","ui","providers","qa"]
for(const role of roles){
  assert.ok(readFileSync('coordination/prompts/'+role+'.md','utf8').includes('crate2/'))
  assert.match(readFileSync('coordination/status/'+role+'.md','utf8'),/^State: (ready|active|review|blocked|done)$/m)
}
const readPlan = name => readFileSync('coordination/'+name,'utf8')
const master = readPlan('MASTER.md')
const numbers = n => Array.from({length:n},(_,i)=>i+1)
assert.deepEqual([...master.matchAll(/^## (\d+)\. /gm)].map(m=>+m[1]), numbers(24))
assert.deepEqual([...master.matchAll(/^PHASE (\d+)$/gm)].map(m=>+m[1]), numbers(11))
assert.deepEqual([...master.split('## 23.')[1].split('## 24.')[0].matchAll(/^(\d+)\. /gm)].map(m=>+m[1]), numbers(16))
const assignments = [...readPlan('SECTIONS.md').matchAll(/^\| \[(\w+)\]\(prompts\/\1\.md\) \| ([\d, -]+) \|$/gm)]
assert.deepEqual(assignments.map(m=>m[1]),[...roles,'review'])
for(const [,role,sections] of assignments){
  const prompt=readPlan('prompts/'+role+'.md')
  assert.ok(prompt.includes('../MASTER.md') && prompt.includes('and sections '+sections+'.'),role)
}
for(const file of ['LOCAL.md','local.mjs']) assert.ok(readPlan(file).includes('MASTER.md') && readPlan(file).includes('SECTIONS.md'))
console.log('Verified 24 sections, 11 phases, 16 deliverables and 11 role prompts.')
const tests=readdirSync('v2',{recursive:true}).filter(p=>p.endsWith('.test.mjs')).map(p=>'v2/'+p)
assert.ok(tests.includes('v2/qa/pipeline.test.mjs'))
process.exitCode=spawnSync(process.execPath,['--test',...tests],{stdio:'inherit'}).status??1
