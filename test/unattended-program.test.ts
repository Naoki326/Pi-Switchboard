import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { once } from 'node:events'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { temporaryRoot } from './fixture.ts'

test('无模型、提交进程退出，硬中断后先挂起，明确重试从原快照重建，核验副本不污染整体交付', { timeout: 60000 }, async t => {
  const root = temporaryRoot('unattended-')
  const dir = join(root, 'board'), project = join(root, 'source')
  mkdirSync(project)
  writeFileSync(join(project, 'input'), 'original')
  async function boot() {
    const child = fork(new URL('../src/server.ts', import.meta.url), {
      execArgv: [], env: { HOME: root, PATH: process.env.PATH, TMPDIR: root, PORT: '0',
        SWITCHBOARD_DIR: dir, PI_CODING_AGENT_DIR: join(root, 'empty'), SWITCHBOARD_SLOTS: '1' },
    })
    const exit = once(child, 'exit')
    t.after(async () => {
      if (child.connected) child.disconnect()
      await exit
    })
    const [url] = await Promise.race([once(child, 'message'), exit.then(() => { throw Error('启动失败') })])
    return { child, url, exit }
  }
  const first = await boot()
  const config = { name: '独立打包', goal: '交回已校验文件', enabled: true, steps: [
    { id: 'build', kind: 'program', agentId: 1, timeoutSeconds: 20, retries: 2,
      text: 'if [ "$SWITCHBOARD_ATTEMPT" = 1 ]; then echo partial > result; echo started; sleep 16; exit 1; fi; test ! -e result && cat input > result',
      verify: 'test "$(cat result)" = original && echo temporary > scratch' },
    { id: 'release', kind: 'program', agentId: 1, timeoutSeconds: 10, retries: 0, submit: '交回已校验的 bundle',
      text: 'test ! -e scratch && cat result result > bundle', verify: 'test "$(cat bundle)" = originaloriginal && echo verified' },
  ] }
  const client = `
    async function post(path, data) {
      const response = await fetch(process.argv[1]+'/api/'+path, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})
      if (!response.ok) throw Error(await response.text())
      return response.json()
    }
    await post('agents',{name:'打包',role:'制作',provider:'offline',model:'unused'})
    const {id: projectId} = await post('projects',{path:process.argv[2]})
    const {id,revision} = await post('workflows',JSON.parse(process.argv[3]))
    const start = () => post('workflows/'+id+'/start',{projectId, revision,requestId:'one'})
    const [a,b] = await Promise.all([start(),start()])
    if(a.taskId!==b.taskId) throw Error('重复启动')
  `
  execFileSync(process.execPath,['--input-type=module','-e',client,first.url,project,JSON.stringify(config)],{timeout:10000})
  const db = new DatabaseSync(join(dir,'board.sqlite'), {readOnly:true, timeout:500})
  t.after(() => db.close())
  async function until(sql: string) {
    for(let i=0;i<210;i++) {
      if(db.prepare(sql).get()) return
      await delay(100)
    }
    assert.fail(JSON.stringify(db.prepare('SELECT status,error,lastActivity FROM runs').all()))
  }
  await until("SELECT 1 FROM runs WHERE status='running' AND output LIKE '%started%'")
  first.child.kill('SIGKILL')
  await first.exit
  writeFileSync(join(project, 'input'), 'changed')
  db.exec('BEGIN; SELECT count(*) FROM runs')
  const release = delay(1600).then(() => db.exec('COMMIT'))
  const next = await boot().finally(() => release)
  await until("SELECT 1 FROM workflow_tasks WHERE json_extract(state,'$.status')='failed'")
  const { instances: [held] } = await (await fetch(next.url + '/api/workflows', { signal: AbortSignal.timeout(4000) })).json()
  assert.match(held.log.at(-1).message, /失联/)
  assert.equal(db.prepare('SELECT count(*) n FROM runs').get()!.n, 1)
  const retry = await fetch(next.url + '/api/workflows/tasks/' + held.taskId, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(4000),
    body: JSON.stringify({ action: 'retry', revision: held.revision }),
  })
  assert.ok(retry.ok, await retry.text())
  await until("SELECT 1 FROM workflow_tasks WHERE json_extract(state,'$.status')='completed'")
  const runs = db.prepare('SELECT id,status,output,deliveryCommit,revision,retryOf,sourceRunId FROM runs ORDER BY rowid').all()
  assert.deepEqual(runs.map(r=>r.status), ['interrupted','succeeded','succeeded'])
  assert.equal(runs[1].retryOf, runs[0].id)
  assert.equal(runs[2].sourceRunId, runs[1].id)
  assert.match(String(runs[2].output), /verified/)
  const res = await fetch(next.url + '/api/runs/' + runs[2].id + '/report', {signal:AbortSignal.timeout(4000)})
  const {changes} = await res.json()
  assert.equal(changes.tree, runs[2].revision)
  assert.ok(runs[2].deliveryCommit)
  assert.match(changes.patch,/\+originaloriginal/)
  assert.doesNotMatch(changes.patch,/temporary|partial|changed/)
  assert.equal(existsSync(join(project,'bundle')),false)
  assert.equal(db.prepare('SELECT acceptedAt FROM tasks').get()!.acceptedAt,null)
  console.log('无人值守核验通过', runs.map(r=>r.status), changes.tree)
})
