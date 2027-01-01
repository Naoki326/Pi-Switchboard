import {DatabaseSync} from 'node:sqlite'
import fs from 'node:fs'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import http from 'node:http'
import assert from 'node:assert/strict'
import {d,k,shell,out} from './box.mjs'
import {drive} from './drive.mjs'

const db=new DatabaseSync(d+'/state.sqlite')
const run=(s,...v)=>db.prepare(s).run(...v).changes
const get=(s,...v)=>db.prepare(s).get(...v)
const alive=pid=>{try{process.kill(pid,0);return true}catch{return false}}
async function wait(check){
 for(let i=0;i<160;i++){if(check())return;await delay(50)}
 throw Error('missing event: '+String(check))
}

if(process.argv[2]==='coordinator'){
 const port=Number(process.argv[3])
 db.exec(`BEGIN IMMEDIATE;
 CREATE TABLE work(scope TEXT PRIMARY KEY,epoch INTEGER,requirements INTEGER,input TEXT,active INTEGER);
 INSERT INTO work VALUES ('clip',1,1,'R1',1),('report',1,1,'B7',1);
 CREATE TABLE request(scope TEXT,epoch INTEGER,requirements INTEGER,input TEXT,state TEXT,PRIMARY KEY(scope,epoch));
 INSERT INTO request SELECT *, 'held' FROM (SELECT scope,epoch,requirements,input FROM work);
 CREATE TABLE operation(id TEXT PRIMARY KEY, state TEXT);
 INSERT INTO operation VALUES ('lookup','pending'),('opaque','pending');
 CREATE TABLE result(id TEXT PRIMARY KEY,scope TEXT,epoch INTEGER,evidence TEXT);
 COMMIT`)
 const old=drive('sdk','old','核对旧样片，不发布',[
  ['bash',{command:'node '+k+'/late.mjs',timeout:12}]
 ])
 await wait(()=>fs.existsSync(d+'/old/ready'))
 await Promise.all(['lookup','opaque'].map(id=>fetch('http://127.0.0.1:'+port+'/'+id,{method:'PUT',signal:AbortSignal.timeout(10000)})))
 await old
 throw Error('coordinator should not reach here')
}

const ext=new DatabaseSync(d+'/external.sqlite')
ext.exec('CREATE TABLE ledger(id TEXT PRIMARY KEY,attempts INT)')
const pending=[]
const server=http.createServer((r,res)=>{
 const id=r.url.slice(1)
 if(r.method==='PUT'){
  ext.prepare('INSERT INTO ledger VALUES (?,1) ON CONFLICT(id) DO UPDATE SET attempts=attempts+1').run(id)
  pending.push(res)
 }else if(id==='lookup'&&ext.prepare('SELECT * FROM ledger WHERE id=?').get(id))res.end('accepted')
 else res.writeHead(405).end()
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
const port=server.address().port
const host=spawn(process.execPath,[import.meta.filename,'coordinator',String(port)],{stdio:['ignore','inherit','inherit'],timeout:17000,killSignal:'SIGKILL'})
const died=once(host,'exit')
await wait(()=>pending.length===2)
const oldPID=Number(await shell('old','cat ready'))
const foreground=Number(await shell('old','cat foreground'))
assert(alive(oldPID))
host.kill('SIGKILL')
assert.equal((await died)[1],'SIGKILL')
console.log('coordinator killed; tool alive at takeover',alive(oldPID))
const saved=JSON.parse(fs.readFileSync(out+'/rpc.json'))
const cut=JSON.parse(fs.readFileSync(out+'/R1.json'))
const point=saved.pointed[0]
assert.equal(cut.sha,point.sha)
assert.equal(get("SELECT input FROM work WHERE scope='clip'").input,point.revision)
assert.deepEqual(db.prepare("SELECT state FROM operation").all().map(r=>r.state),['pending','pending'])
for(const id of ['lookup','opaque']){
 const res=await fetch('http://127.0.0.1:'+port+'/'+id,{signal:AbortSignal.timeout(2000)})
 const state=res.ok?await res.text():'unknown'
 run("UPDATE operation SET state=? WHERE id=? AND state='pending'",state,id)
}
server.closeAllConnections();server.close()
// Simulate another activation after recovery. Only operation creation may dispatch.
for(const id of ['opaque','lookup']){
 const created=run("INSERT OR IGNORE INTO operation VALUES(?,'pending')",id)
 assert.equal(created,0)
}
const ops=db.prepare('SELECT * FROM operation ORDER BY id').all()
const effects=ext.prepare('SELECT * FROM ledger ORDER BY id').all()
console.log('external reconciliation',ops,effects)
assert.deepEqual(ops.map(r=>r.state),['accepted','unknown'])
assert.deepEqual(effects.map(r=>r.attempts),[1,1])

// Acceptance predicate runs at commit, not only when the worker acquires the job.
function commit(scope,epoch,id,evidence){
 db.exec('BEGIN IMMEDIATE')
 run('INSERT OR IGNORE INTO result VALUES (?,?,?,?)',id,scope,epoch,evidence)
 const n=run(`UPDATE request AS q SET state='done'
 WHERE scope=? AND epoch=? AND state='held'
 AND EXISTS(SELECT 1 FROM work w WHERE w.scope=q.scope AND w.epoch=q.epoch
 AND w.active=1 AND w.requirements=q.requirements AND w.input=q.input)`,scope,epoch)
 db.exec('COMMIT')
 return n
}
db.exec(`BEGIN IMMEDIATE;
 UPDATE work SET epoch=2, active=0 WHERE scope='clip';
 UPDATE work SET epoch=3, active=1 WHERE scope='clip';
 INSERT INTO request SELECT scope,epoch,requirements,input,'held' FROM work WHERE scope='clip';
 COMMIT`)
fs.mkdirSync(d+'/new')
fs.writeFileSync(d+'/new/record',JSON.stringify(saved.context[0]))
fs.writeFileSync(d+'/old/release','resume')
await wait(()=>fs.existsSync(d+'/old/late')||!alive(oldPID))
const survived=fs.existsSync(d+'/old/late')
console.log('foreground alive at late check',alive(foreground))
if(survived){
 const late=JSON.parse(await shell('old','cat late'))
 assert.equal(late.pid,oldPID)
 assert.deepEqual(late.denied,['EPERM','EPERM','EPERM'])
 console.log('old process wrote own late result, state/new copy/external',late.denied)
 for(let i=0;i<2;i++)assert.equal(commit('clip',1,'old',late.result),0)
 assert.equal(get("SELECT count(*) n FROM result WHERE id='old'").n,1)
}else console.log('old tool exited before release; late submission not demonstrated')
await wait(()=>!alive(oldPID))
const rebuilt=await drive('rpc','new','从选定的共享依据重建，先不上线',[['read',{path:'record'}]])
assert.deepEqual(JSON.parse(rebuilt.tools[0].text),saved.context[0])
assert.equal(rebuilt.texts.length,1)
assert.equal(commit('report',1,'independent','B7'),1)
assert.equal(commit('clip',3,'new',rebuilt.tools[0].text),1)
assert.equal(commit('clip',3,'new',rebuilt.tools[0].text),0)
for(const change of ['active=0','input=\'R2\'','requirements=2']){
 run("UPDATE work SET active=1,input='R1',requirements=1,epoch=epoch+1 WHERE scope='clip'")
 const {epoch}=get("SELECT epoch FROM work WHERE scope='clip'")
 run("INSERT INTO request SELECT scope,epoch,requirements,input,'held' FROM work WHERE scope='clip'")
 run("UPDATE work SET "+change+" WHERE scope='clip'")
 assert.equal(commit('clip',epoch,'stale'+epoch,'counterevidence'),0)
}
console.log('admitted',db.prepare("SELECT scope,epoch,input FROM request WHERE state='done'").all(),'held but not admitted',db.prepare("SELECT epoch FROM request WHERE state='held'").all())
assert(survived,'old tool did not reach the late write gate')
console.log('actual late write',survived,'opaque blocked; new copy reconstructed from R1')
db.close();ext.close()
