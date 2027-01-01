import {d,out} from './box.mjs'
import {drive} from './drive.mjs'
import {once} from 'node:events'
import http from 'node:http'
import fs from 'node:fs'
import {setTimeout as delay} from 'node:timers/promises'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'

const trace=[]
let inFlight=0
const server=http.createServer(async(req,res)=>{
 const id=req.url.slice(1)
 let body=''
 for await(const chunk of req)body+=chunk
 const {posted,provider}=JSON.parse(body)
 const record={id,provider,inFlight:++inFlight,waitMs:Math.round(performance.now()-posted),start:Date.now()}
 trace.push(record)
 const status=id==='limited'&&trace.filter(r=>r.id===id).length===1?429:200
 record.status=status
 res.once('finish',()=>{inFlight--;record.finish=Date.now()})
 if(id==='held'||id==='busy')holds.set(id,res)
 else{
  await delay(12)
  if(status===429)res.writeHead(429,{'Retry-After':'1'})
  res.end(id)
 }
})
const holds=new Map()
server.listen(0,'127.0.0.1')
await once(server,'listening')
async function wait(check){
 for(let i=0;i<400;i++){if(check())return;await delay(10)}
 throw Error('missing '+check)
}

function gate(policy,cap=2){
 const pending=[],blocked=new Map()
 let used=0,streak=0
 function pump(){
  if(used>=cap||!pending.length)return
  const eligible=pending.filter(j=>(blocked.get(j.provider)||0)<=Date.now())
  if(!eligible.length)return
  const urgent=eligible.find(j=>j.urgent)
  const due=eligible.find(j=>!j.urgent)
  const job=policy==='fifo'?eligible[0]:policy==='bounded'&&due&&streak>=2?due:urgent||due
  pending.splice(pending.indexOf(job),1)
  streak=job.urgent?streak+1:0
  used++
  send(job).then(()=>{used--;pump()},job.reject)
  pump()
 }
 async function send(j){
  const response=await fetch('http://127.0.0.1:'+server.address().port+'/'+j.id,{
   signal:AbortSignal.timeout(8000),method:'POST',body:JSON.stringify({posted:j.posted,provider:j.provider,content:j.content})})
  assert.equal(await response.text(),j.id)
  if(response.status===429&&!j.retried){
   j.retried=true
   const ms=Number(response.headers.get('retry-after'))*1000
   blocked.set(j.provider,Date.now()+ms)
   pending.unshift(j)
   setTimeout(pump,ms+5)
  }else{
   assert.equal(response.status,200)
   j.resolve()
  }
 }
 return {pending,offer:(id,urgent=false,provider='A',content='fixture')=>new Promise((resolve,reject)=>{
  pending.push({id,posted:performance.now(),urgent,provider,content,resolve,reject})
  pump()
 })}
}
const trials=[]
function release(id){holds.get(id).end(id);holds.delete(id)}
for(let i=0;i<5;i++)for(const policy of ['fifo','strict','bounded']){
 const {offer}=gate(policy)
 const start=trace.length
 const slow=offer('held')
 await wait(()=>holds.has('held'))
 const busy=offer('busy')
 await wait(()=>holds.has('busy'))
 const group=['debt','background','review','dm1','dm2','dm3','dm4','dm5','dm6','dm7','dm8']
 const batch=group.map(id=>offer(id,id.startsWith('dm')))
 assert.equal(trace.length,start+2)
 release('busy')
 await Promise.all([busy,...batch])
 release('held');await slow
 const records=trace.slice(start),served=records.slice(2)
 assert.deepEqual(served.map(r=>r.id).sort(),group.sort())
 assert(records.every(r=>r.finish&&r.status===200))
 const peak=Math.max(...records.map(r=>r.inFlight))
 assert.equal(peak,2)
 trials.push({policy,peak,firstDM:served.findIndex(r=>r.id==='dm1')+1,debt:served.findIndex(r=>r.id==='debt')+1,
  wait:served.find(r=>r.id==='dm1').waitMs,records})
}
for(const p of ['fifo','strict','bounded']){
 const sample=trials.filter(r=>r.policy===p)
 const waits=sample.map(r=>r.wait).sort((a,b)=>a-b)
 console.log(p,'first DM / debt ranks',sample.map(r=>[r.firstDM,r.debt]),'ms min median max',waits[0],waits[2],waits[4])
}
// The local client can disconnect before remote work stops. Observe the remote worker,
 // not the number of connected HTTP clients.
async function cancelCase(waitForReceipt){
 const jobs=new Set(),seen=[]
 const remote=http.createServer(async(req,res)=>{
  jobs.add(req.url);seen.push({path:req.url,working:jobs.size})
  if(req.url==='/old')await wait(()=>released)
  jobs.delete(req.url)
  res.end(req.url)
 })
 let released=false
 remote.listen(0,'127.0.0.1');await once(remote,'listening')
 const url='http://127.0.0.1:'+remote.address().port
 const controller=new AbortController()
 const pending=fetch(url+'/old',{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(3000)])}).catch(e=>e.name)
 await wait(()=>jobs.has('/old'))
 controller.abort()
 assert.equal(await pending,'AbortError')
 assert(jobs.has('/old'))
 if(waitForReceipt){released=true;await wait(()=>!jobs.has('/old'))}
 const next=await fetch(url+'/new',{signal:AbortSignal.timeout(3000)})
 assert.equal(await next.text(),'/new')
 released=true
 await wait(()=>!jobs.size)
 remote.closeAllConnections();remote.close()
 assert.equal(seen[1].working,waitForReceipt?1:2)
 return seen
}
const cancellation={localClose:await cancelCase(false),confirmed:await cancelCase(true)}
console.log('remote work after abort',cancellation)
const at=trace.length
const retry=gate('bounded',1)
await Promise.all([retry.offer('limited'),retry.offer('same-source'),retry.offer('other-source',false,'B')])
const actual=trace.slice(at)
assert.deepEqual(actual.map(r=>r.id),['limited','other-source','limited','same-source'])
assert(actual[2].start-actual[0].finish>=1000)
console.log('backoff',actual.map(r=>[r.id,r.status,r.start-actual[0].start]))

// A real Pi tool stays busy while an independent Pi conversation takes the same provider lane.
const start=trace.length
const {offer}=gate('bounded',1)
const task=drive('sdk','background','巡视筛选导出',[
 ['bash',{command:'touch occupied; for i in {1..120}; do test -e release && exit 0; sleep 0.05; done; exit 1',timeout:9}]
],{request:(n,t)=>offer('work'+n,false,'A',t)})
await wait(()=>fs.existsSync(d+'/background/occupied'))
await drive('rpc','direct','这份数据在哪里',[],{request:(_,t)=>offer('direct',true,'A',t)})
fs.writeFileSync(d+'/background/release','go')
await task
const turns=trace.slice(start).map(r=>r.id)
assert.deepEqual(turns,['work0','direct','work1'])
console.log('tool overlap, limit 1',turns)

const desk=new DatabaseSync(d+'/watch.sqlite')
desk.exec(`CREATE TABLE duties(scope PRIMARY KEY,active,last);
INSERT INTO duties VALUES('export',1,NULL),('one-off',0,NULL);
CREATE TABLE promise(id INTEGER PRIMARY KEY, scope, state);
CREATE UNIQUE INDEX one_open ON promise(scope) WHERE state='open'`)
const bytes=f=>fs.readFileSync(out+'/'+f+'.csv','utf8')
const before=bytes('rpc-before'),after=bytes('rpc-result')
const expected=fs.readFileSync('docs/evidence/artifact-reader/AR-18/reopen-b7.csv','utf8').trim().split(/\r?\n/).filter((l,i)=>!i||l.split(',')[1]==='390').join('\n')
const calls=trace.length
async function observe(scope,content){
 const duty=desk.prepare('SELECT * FROM duties WHERE scope=?').get(scope)
 if(!duty.active||!content)return
 const ok=Number(content.trim()===expected)
 desk.exec('BEGIN IMMEDIATE')
 desk.prepare('UPDATE duties SET last=? WHERE scope=?').run(ok,scope)
 let id
 if(!ok&&duty.last!==0)id=desk.prepare("INSERT OR IGNORE INTO promise(scope,state) VALUES(?,'open') RETURNING id").get(scope)?.id
 desk.exec('COMMIT')
 if(id)await offer('incident'+id)
}
for(const file of [after,before,null,before,after,before])await observe('export',file)
assert.equal(trace.length-calls,1)
desk.exec("UPDATE promise SET state='handled' WHERE id=1")
for(const file of [after,before,before])await observe('export',file)
desk.exec("UPDATE duties SET active=0 WHERE scope='export'")
for(const scope of ['one-off','export'])for(const file of [after,before])await observe(scope,file)
assert.equal(trace.length-calls,2)
assert.equal(desk.prepare("SELECT count(*) n FROM promise WHERE state='open'").get().n,1)
console.log('fixed observation policy',trace.slice(calls).map(r=>r.id),'stopped duties, open promise preserved')
fs.writeFileSync(out+'/load.json',JSON.stringify({trials,cancellation,extras:trace.slice(at)},null,2))
desk.close()
server.close()
