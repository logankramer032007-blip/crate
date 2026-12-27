import {spawnSync,execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
process.chdir(fileURLToPath(new URL('../',import.meta.url)))
function stop(msg){console.error(msg);process.exit(1)}
if(Number(process.versions.node.split('.')[0])<22) stop('Use Node.js 22 or newer.')
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim()
if(git('branch','--show-current')!=='crate2/integration') stop('Open a dedicated crate2/integration clone.')
if(git('status','--porcelain')) stop('Existing changes preserved. Resume the existing Codex session or use a fresh checkout.')
const plan=readFileSync('coordination/LOCAL.md','utf8')
const roles=[...plan.matchAll(/^\|([a-z]+)\|([^|]+)\|/gm)]
if(roles.length!==10||new Set(roles.map(r=>r[2])).size!==10) stop('Check role assignments.')
if(!/^max_concurrent_threads_per_session = 10$/m.test(readFileSync('.codex/config.toml','utf8'))) stop('Review project agent limit.')
const run=(exe,args,opts={})=>{const r=spawnSync(exe,args,{stdio:'inherit',...opts});if(r.error)stop(r.error.message);process.exitCode=r.status??1;if(process.exitCode)process.exit(process.exitCode)}
run(process.execPath,['coordination/check.mjs'])
if(process.argv.includes('--check'))process.exit(0)
const prompt='Read coordination/MASTER.md in full, coordination/SECTIONS.md and coordination/LOCAL.md. Execute the full specification. Assign each of the ten parallel workers its required sections. Reuse active work and verify coverage after every phase. Preserve the existing checkpoint and report actual progress.'
const args=['-c','agents.max_concurrent_threads_per_session=10',prompt]
if(process.platform==='win32'){
  // Only fixed strings go to cmd.exe. Never interpolate repository or user data.
  run('cmd.exe',['/d','/c','npx --yes @openai/codex@latest -c agents.max_concurrent_threads_per_session=10 "'+prompt+'"'],{windowsVerbatimArguments:true})
}else run('npx',['--yes','@openai/codex@latest',...args])
