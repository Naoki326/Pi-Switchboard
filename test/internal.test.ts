import test from 'node:test'
import assert from 'node:assert/strict'
import {setTimeout as delay} from 'node:timers/promises'
import {launch,prepare,waitRun} from './fixture.ts'
import type {Task} from '../src/model.ts'
async function finish(app:Awaited<ReturnType<typeof launch>>, id:string) {
  for (let n=0;n<160;n++) {
    const v=await app.request('/runs/'+id+'/internal')
    if (v.status!=='running') { assert.equal(v.status,'succeeded',v.error); return v }
    await delay(100)
  }
  throw Error('未交回')
}
test('同一个子任务独立封存两次内部交件，不增加项目、任务、验收或可重试动作',async t=>{
  const app=await launch()
  t.after(app.close)
  const {projectId,agentId}=await prepare(app)
  const {id}=await app.request('/tasks',{projectId,goal:'总工作'})
  const path='/tasks/'+id+'/children'
  const {id:child}=await app.request(path,{goal:'独立材料不传给其他人'})
  await assert.rejects(app.request('/tasks/'+child+'/children',{goal:'三级'}),/两层/)
  const url='/tasks/'+child+'/internal-runs'
  const packet={label:'小样',agentId,instruction:'分开交回稿件与说明',files:{'sample.txt':'dGVzdA=='},requestId:'A'}
  await assert.rejects(app.request(url,{...packet,files:{'../bad':'a'}}),/材料/)
  const a=await app.request(url,packet)
  assert.equal((await app.request(url,packet)).runId,a.runId)
  await assert.rejects(app.request(url,{...packet,label:'换稿'}),/替换/)
  const b=await app.request(url,{...packet,requestId:'B'})
  assert.notEqual(a.runId,b.runId)
  for (const {runId} of [a,b]) {
    const record=await finish(app,runId)
    assert.equal(record.taskId,child)
    const artifact=await app.request('/runs/'+runId+'/artifact')
    assert.equal(artifact.taskId,child)
    assert.equal(artifact.kind,'snapshot')
    await assert.rejects(app.request('/tasks/'+child+'/accept',{runId}))
  }
  const d=await app.request('/desk')
  assert.equal(d.projects.length,1)
  assert.equal(d.tasks.length,2)
  const task=d.tasks.find((t:Task)=>t.id===child)
  assert.equal(task.runs.length,0)
  assert.equal(task.internal.length,2)
  assert.ok(task.internal.every((r:{artifact:boolean})=>r.artifact))
})
test('历史建档完整核验与回滚，旧链接保留；已绑定程序多次进入同一个子任务', async t=>{
  const app=await launch()
  t.after(app.close)
  const {projectId,agentId}=await prepare(app)
  const {id:parentId}=await app.request('/tasks',{projectId,goal:'主线'})
  const {id}=await app.request('/tasks',{projectId,goal:'制作'})
  const {id:taskId}=await app.request('/tasks/'+id+'/children',{goal:'旧记录'})
  const {id:runId}=await app.request('/tasks/'+taskId+'/runs',{agentId,requestId:'first'})
  await waitRun(app,runId,r=>r.status==='succeeded')
  const def=await app.request('/workflows',{name:'一步',enabled:true,goal:'处理材料',steps:[{
    id:'run',kind:'program',text:'echo ok > out.txt',verify:'grep ok out.txt',timeoutSeconds:15,retries:0,agentId
  }]})
  const body={projectId,parentId,sources:[{taskId,projectId,runId,parentTaskId:id}],workflows:[{workflowId:def.id,projectId,revision:def.revision}]}
  const url='/tasks/'+id+'/organize'
  await assert.rejects(app.request(url,{...body,workflows:[{...body.workflows[0],revision:22}]}))
  const task=async(n:number)=>(await app.request('/desk')).tasks.find((t:Task)=>t.id===n)
  assert.equal((await task(taskId)).archivedAt,null)
  await app.request(url,body)
  await app.request(url,body)
  assert.equal((await task(id)).parentTaskId,parentId)
  assert.equal((await task(taskId)).internalOf,id)
  assert.ok((await task(taskId)).archivedAt)
  assert.equal((await task(taskId)).runs[0].id,runId)
  const start=(requestId:string)=>app.request('/workflows/'+def.id+'/start',{requestId,projectId,revision:def.revision})
  const a=await start('a')
  assert.equal((await start('a')).runId,a.runId)
  await finish(app,a.runId)
  const b=await start('b')
  await finish(app,b.runId)
  assert.equal(a.taskId,id)
  assert.equal(b.taskId,id)
  const source = await app.request('/events', {name:'已绑定',goal:'测试',enabled:true,projectId,workflowId:def.id,
    trigger:{kind:'webhook',field:'',equals:''}})
  const fire = async () => {
    const response = await fetch(app.url + '/api/hooks/' + source.id,{method:'POST',body:'{}',signal:AbortSignal.timeout(5000),
      headers:{'Content-Type':'application/json','X-Switchboard-Key':source.key,'Idempotency-Key':'delivery'}})
    assert.equal(response.status,200)
    return await response.json()
  }
  const event=await fire()
  assert.equal(event.taskId,id)
  assert.deepEqual(await fire(),event)
  await finish(app,event.runId)
  assert.equal((await task(id)).internal.length,4)
  assert.equal((await app.request('/desk')).tasks.length,3)
})
