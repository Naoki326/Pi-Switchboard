import {DatabaseSync} from 'node:sqlite'
import {d,shell} from './box.mjs'
import assert from 'node:assert/strict'
import {drive} from './drive.mjs'
import fs from 'node:fs'
const [mode,stage]=process.argv.slice(2)
const db=new DatabaseSync(d+'/handover.sqlite')
const input=()=>JSON.parse(fs.readFileSync(0,'utf8'))
if(stage==='wait'){
 const {id,file}=input()
 db.exec("CREATE TABLE IF NOT EXISTS handoff(mode TEXT PRIMARY KEY,session TEXT,file TEXT,status TEXT,body TEXT,reply TEXT)")
 db.prepare("INSERT INTO handoff VALUES(?,?,?,'waiting',NULL,NULL)").run(mode,id,file)
}else if(stage==='persist'){
 const {context,child}=input()
 assert.notEqual(child,db.prepare('SELECT session FROM handoff WHERE mode=?').get(mode).session)
 db.exec('BEGIN IMMEDIATE')
 const changed=db.prepare("UPDATE handoff SET status='ready',body=? WHERE mode=? AND status='waiting'").run(JSON.stringify(context),mode)
 assert.equal(changed.changes,1)
 db.exec('COMMIT')
 process.kill(process.pid,'SIGKILL')
}else{
 const request=db.prepare("UPDATE handoff SET status='running' WHERE mode=? AND status='ready' RETURNING *").get(mode)
 if(!request){
  assert.equal(db.prepare('SELECT status FROM handoff WHERE mode=?').get(mode).status,'returned')
  console.log(mode,'duplicate wake ignored')
 }else{
  const saved=request.body
  await shell(mode+'-parent',"printf '%s' '"+Buffer.from(saved).toString('base64')+"' | base64 -D >context.json")
  const resumed=await drive(mode,mode+'-parent','/skill:pstack-poteto-mode evidence',[
   ['read',{path:'context.json'}],
   messages=>{
    const result=messages.at(-1)
    assert.equal(result.role,'toolResult')
    assert.equal(result.content[0].text,saved)
    const records=JSON.parse(result.content[0].text)
    return ['point',{ref:JSON.stringify(records.slice(0,2).map(x=>x.ref))}]
   }
  ],{file:request.file})
  assert.equal(request.session,resumed.id)
  assert.equal(resumed.texts.at(-1),'/skill:pstack-poteto-mode evidence')
  assert.equal(resumed.requests[0].messages.filter(m=>m.role==='toolResult').length,2)
  const reply=JSON.parse(resumed.tools[1].text)
  assert.equal(reply.requested,'point')
  assert.deepEqual(JSON.parse(reply.ref),JSON.parse(saved).slice(0,2).map(r=>r.ref))
  assert.equal(db.prepare("UPDATE handoff SET status='returned',reply=? WHERE mode=? AND status='running'").run(reply.ref,mode).changes,1)
 }
}
db.close()
