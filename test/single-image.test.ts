import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { type AddressInfo } from 'node:net'
import { createServer as http } from 'node:http'
import { once } from 'node:events'
import { bindImage, imageTicket, installSingleImages, singleImage } from '../src/single-image.ts'
import { sessionRuntime } from '../src/network.ts'
import { launch, prepare, waitRun } from './fixture.ts'
const hash = (text:string) => createHash('sha256').update(text).digest('hex')
const order = {prompt:hash('a'), references:[hash('b')]}

test('单图限定执行和输入；第二个会话即使改参数或上一次送达不明也不能重领', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`CREATE TABLE tasks(id INTEGER PRIMARY KEY); INSERT INTO tasks VALUES (1);
      CREATE TABLE projects(id,path); INSERT INTO projects VALUES(4,'/p');
      CREATE TABLE runs(id,taskId,agentId,cwd,access,transferId,parentRunId,sourceRunId,consultants,autonomous,status);
      INSERT INTO runs VALUES('r',1,7,'/p','develop',null,null,null,'[]',0,'running')`)
    installSingleImages(db)
    assert.throws(() => singleImage(db,1,4,7,{...order, references:['oops']}))
    singleImage(db,1,4,7,order)
    assert.throws(() => bindImage(db,1,'x'))
    bindImage(db,1,'r')
    assert.throws(() => bindImage(db,1,'r'))
    const ticket = imageTicket(db,'r')!
    const refs = [Buffer.from('b')]
    assert.throws(() => ticket.claim('x',refs,false))
    assert.throws(() => ticket.claim('a',[],false))
    ticket.claim('a',refs,false)
    installSingleImages(db)
    assert.throws(() => imageTicket(db,'r')!.claim('a',refs,false))
    ticket.received(Buffer.from('png'))
    assert.throws(() => ticket.received(Buffer.from('replacement')))
    assert.equal(db.prepare('SELECT digest FROM single_images').get()!.digest,hash('png'))
  } finally { db.close() }
})

test('单图传输丢失响应后，底层重发也不能第二次到达；不影响同时发生的普通调用', {timeout:15000}, async () => {
  let sent=0
  const server=http((req,res)=>{sent++; res.writeHead(503); res.end('unavailable')})
  server.listen(0,'127.0.0.1'); await once(server,'listening')
  const url=`http://127.0.0.1:${(server.address() as AddressInfo).port}/images/generations`
  const runtime=await sessionRuntime({mode:'direct'})
  const post=async()=>{const r=await fetch(url,{method:'POST',signal:AbortSignal.timeout(2500)}); await r.text(); return r.status}
  try {
    await runtime.withNetwork(async()=>{
      assert.equal(await post(),503)
      await assert.rejects(post)
    },Date.now()+8000)
    assert.equal(sent,1)
    await assert.rejects(async()=>runtime.withNetwork(post,Date.now()-1))
    assert.equal(sent,1)
    await runtime.withNetwork(post)
    assert.equal(sent,2)
  } finally {await runtime.dispose();server.closeAllConnections();server.close()}
})

test('临时工作台：单图直接委派，不允许人工或自动接续重派', {timeout:45000},async t=>{
  const app=await launch(); t.after(()=>app.close())
  const {projectId,agentId}=await prepare(app)
  const body={goal:'验证单图工作',projectId,agentId,singleImage:order}
  const task=await app.request('/tasks',body)
  const endpoint=`/tasks/${task.id}/single-image`
  assert.deepEqual((await app.request(endpoint)).request,order)
  const url=`/tasks/${task.id}/runs`, input={requestId:'once',projectId,agentId,consultantIds:[],collaborate:false,autonomous:false}
  const run=await app.request(url,input)
  assert.equal((await app.request(endpoint)).runId,run.id)
  await waitRun(app,run.id,r=>r.status!=='running')
  assert.equal((await app.request(url,input)).id,run.id)
  await assert.rejects(app.request(url,{...input,requestId:'twice'}))
  assert.equal((await app.request(endpoint)).claimed,null)
})
