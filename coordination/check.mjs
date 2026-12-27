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
const tests=readdirSync('v2',{recursive:true}).filter(p=>p.endsWith('.test.mjs')).map(p=>'v2/'+p)
assert.ok(tests.includes('v2/qa/pipeline.test.mjs'))
process.exitCode=spawnSync(process.execPath,['--test',...tests],{stdio:'inherit'}).status??1
