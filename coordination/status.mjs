import {execFileSync} from 'node:child_process'
const git=(...args)=>execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
for(const role of ["lead","audio","catalog","graph","ranking","taste","performance","ui","providers","qa"]){
 const tip='origin/crate2/'+(role==='lead'?'integration':role)
 try{
 const state=git('show',tip+':coordination/status/'+role+'.md').match(/^State: (.+)$/m)?.[1]
 const ahead=git('rev-list','--count',(role==='lead'?'origin/main':'origin/crate2/integration')+'..'+tip)
 console.log(role,state,git('rev-parse','--short',tip),ahead+' outstanding commits')
 }catch{console.log(role,'unavailable, fetch origin and check branch')}
}