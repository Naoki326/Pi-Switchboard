import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { type AddressInfo } from 'node:net'
import { createServer as http } from 'node:http'
import { once } from 'node:events'
import { bindImage, imageTicket, installSingleImages, singleImage } from '../src/single-image.ts'
import { projectImageTool } from '../src/image-gen.ts'
import type { Workspace } from '../src/development.ts'
import { sessionRuntime } from '../src/network.ts'
import { outbound } from '../src/outbound.ts'
import { launch, prepare, waitRun } from './fixture.ts'
const hash = (text:string) => createHash('sha256').update(text).digest('hex')
const order = {prompt:hash('a'), references:[hash('b')]}

test('内部单图直接读取固定输入：逐字保留、拒绝换图和改写，仍只允许一次传输', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec("CREATE TABLE runs(id TEXT PRIMARY KEY,status TEXT); INSERT INTO runs VALUES('r','running')")
  installSingleImages(db)
  const prompt='原始  提示。'
  const fixed={prompt,referenced_image_paths:['ref-1.png']}
  const files = new Map([['input.json',JSON.stringify(fixed)],['ref-1.png','原件']])
  db.prepare("INSERT INTO internal_images(runId,request,expires) VALUES('r',?,?)").run(
    JSON.stringify({prompt:hash(prompt),references:[hash('原件')]}),Date.now()+30000)
  const workspace={access:async()=>{},mkdirParent:async()=>{},write:async(path:string,bytes:Buffer)=>{files.set(path,bytes.toString())},
    readFile:async (path:string)=>Buffer.from(files.get(path)!)} as unknown as Workspace
  let sent=0
  const tool=projectImageTool(workspace,{withNetwork:fn=>fn()},{async execute(_id,params){
    sent++
    assert.equal(params.prompt,prompt)
    assert.equal(params.referenced_image_paths.length,1)
    return {content:[{type:'image',data:'YWJj',mimeType:'image/png'}],details:{}}
  }},imageTicket(db,'r'))
  const invoke=()=>tool.execute('once',{prompt:'@input.json'},undefined,undefined,{} as never)
  files.set('ref-1.png','替换')
  await assert.rejects(invoke,/输入|指定/)
  files.set('ref-1.png','原件')
  files.set('input.json',JSON.stringify({...fixed,prompt:prompt.replace('  ',' ')}))
  await assert.rejects(invoke,/指定/)
  files.set('input.json',JSON.stringify(fixed))
  await invoke()
  await assert.rejects(invoke,/禁止重发/)
  assert.equal(sent,1)
  assert.equal(db.prepare('SELECT digest FROM internal_images').get()!.digest,hash('abc'))
})

test('单图限定执行和输入；第二个会话即使改参数或上一次送达不明也不能重领', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`CREATE TABLE tasks(id INTEGER PRIMARY KEY); INSERT INTO tasks VALUES (1);
      CREATE TABLE run_sources(id,runId); INSERT INTO run_sources VALUES(4,'r');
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
  const db = new DatabaseSync(':memory:')
  const owner = { kind: 'run', id: 'single' } as const
  const runtime = await sessionRuntime({ mode: 'direct' }, db, owner)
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
    const rows = outbound(db).history(owner)
    assert.deepEqual(rows.map(r => r.status), [503, 503])
    assert.ok(rows.every(r => r.state === 'finished' && r.sentAt))
  } finally {await runtime.dispose();db.close();server.closeAllConnections();server.close()}
})

test('单图在来源退避期间过期，不允许排到以后补发', { timeout: 5000 }, async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const owner = { kind: 'run', id: 'image' } as const
  const runtime = await sessionRuntime({ mode: 'direct' }, db, owner)
  t.after(() => runtime.dispose())
  let sent = 0
  const server = http((_, res) => {
    sent++
    res.writeHead(429, { 'retry-after-ms': '250' }).end()
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/images/generations`
  const post = async () => (await fetch(url, { method: 'POST' })).text()
  await runtime.withNetwork(post)
  await assert.rejects(runtime.withNetwork(post, Date.now() + 60))
  assert.equal(sent, 1)
  assert.equal(outbound(db).history(owner)[1].state, 'cancelled')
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
