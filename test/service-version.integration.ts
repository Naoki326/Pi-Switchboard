import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import type { Run, Task } from '../src/model.ts'
import { simulator } from './provider.ts'

// This checkout runs its own real single writer, worker, browser preflight and
// replacement servers. The probe reports modules loaded by that process.
test('跨工作核对真实服务：A、B、重复 A，远端失败不改变运行版本', async t => {
  const scratch = resolve('.scratch')
  mkdirSync(scratch, { recursive: true })
  const project = mkdtempSync(join(scratch, 'versions-'))
  const dir = join(project, '.switchboard')
  const lab = await simulator(join(project, '.scratch', 'lab'))
  let shutdown: (() => Promise<void>) | undefined
  t.after(async () => { await shutdown?.(); await lab.close(); rmSync(project, { recursive: true, maxRetries: 5 }) })
  for (const name of ['src','web','test','tsconfig.json','package.json','package-lock.json','.gitignore','dist']) {
    cpSync(name, join(project, name), { recursive: true })
  }
  for (const name of ['A','B','C']) writeFileSync(join(project, `src/feature${name}.ts`), "export default ''\n")
  appendFileSync(join(project, 'src/server.ts'), `
import a from './featureA.ts'
import b from './featureB.ts'
import c from './featureC.ts'
if (c && probation) process.exit(1)
app.get('/probe', (_, res) => res.json(a+b+c))
setInterval(() => { if (existsSync('.scratch/stop')) process.exit(0) }, 100).unref()
`)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, encoding: 'utf8' }).trim()
  git('init','-qb','master')
  git('config','user.name','Local')
  git('config','user.email','local@example.invalid')
  git('config','core.autocrlf','false')
  git('add','.')
  git('commit','-qm','base')
  git('init','--bare','-q','.scratch/local.git')
  git('remote','add','origin',join(project,'.scratch/local.git')) // not the configured public remote: push must fail locally
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const port = (socket.address() as { port: number }).port
  await socket[Symbol.asyncDispose]()
  assert.notEqual(port,4317)
  const url = `http://127.0.0.1:${port}`
  async function start() {
    const proc = fork(join(project,'src/server.ts'), { cwd: project, execArgv: [], env: {
      SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
      TEMP: dir, TMP: dir, PI_CODING_AGENT_DIR: lab.agentDir, PORT: String(port), SWITCHBOARD_DIR: dir,
    } })
    assert.equal(await Promise.race([once(proc,'message').then(([value]) => value), once(proc,'exit')]),url)
  }
  async function stop() {
    const flag = join(project,'.scratch/stop')
    writeFileSync(flag,'')
    while (await fetch(url + '/probe').catch(() => undefined)) await delay(100)
    rmSync(flag)
  }
  await start()
  shutdown = stop
  async function request(path: string, body?: object) {
    const response = await fetch(url + '/api' + path, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    if (!response.ok) throw Error(await response.text())
    return response.json()
  }
  const { id: projectId } = await request('/projects', { path: project })
  const { id: agentId } = await request('/agents', { name: '北辰', role: '开发', provider: 'lab', model: 'lead' })
  writeFileSync(join(dir,'release-git.json'),JSON.stringify({ repo:'Naoki326/Pi-Switchboard', branch:'master', stewardId: agentId }))
  const tasks = (): Promise<Task[]> => request('/tasks')
  async function wait(id: string, done: (run: Run) => boolean) {
    const deadline = Date.now() + 180000
    for (;;) {
      const list = await tasks().catch(error => {
        if (error instanceof TypeError || String(error).includes('正在切换版本')) return []
        throw error
      })
      const run = list.flatMap(task => task.runs).find(r => r.id === id) as Run | undefined
      if (run && done(run)) return run
      if (run?.status === 'failed' || Date.now() > deadline) throw Error(JSON.stringify(run))
      await delay(250)
    }
  }
  async function deliver(name: string) {
    const { id } = await request('/tasks',{ projectId, agentId, goal: '隔离发布演练：启用' + name })
    const r = await request(`/tasks/${id}/runs`,{ agentId, requestId: crypto.randomUUID() })
    return wait(r.id, run => run.status === 'succeeded')
  }
  const probe = async () => (await fetch(url + '/probe')).json()
  async function publish(run: Run, features: string) {
    const { releaseId } = await request(`/tasks/${run.taskId}/release`, { runId: run.id, revision: run.revision, requestId: crypto.randomUUID() })
    const result = await wait(run.id, r => r.release?.id === releaseId &&
      (r.release?.git?.state === 'failed' || ['failed','conflict','rolled_back'].includes(r.release!.status)))
    if (result.release!.status !== 'succeeded') console.error(readFileSync(join(project,'.scratch/releases',releaseId,'release.log'),'utf8'))
    assert.equal(result.release!.status,'succeeded',result.release!.message)
    assert.equal(result.release!.git!.pushed,false)
    assert.equal(await probe(), features)
    assert.ok(result.release!.service?.version, '没有可核对的服务版本')
    assert.equal(result.release!.relation,'current')
    return result.release!
  }
  const a = await deliver('A'), b = await deliver('B')
  await request(`/tasks/${a.taskId}/accept`, { runId: a.id, revision: a.revision })
  const accepted = (await tasks()).find(task => task.id === a.taskId)!.acceptances
  const first = await publish(a,'A')
  const candidate = (await tasks()).find(task => task.id === b.taskId)!.runs[0]
  assert.equal(candidate.runningService?.version,first.service!.version)
  assert.ok(candidate.releasable && !candidate.release)
  const second = await publish(b,'AB')
  const repeat = await publish(a,'AB')
  assert.notEqual(first.service!.version,second.service!.version)
  assert.equal(second.service!.version,repeat.service!.version)
  git('commit','--allow-empty','-qm','advance locally')
  assert.notEqual(git('rev-parse','HEAD'),repeat.git!.commit)
  await stop(); await start()
  assert.equal(await probe(),'AB')
  const all = (await tasks()).flatMap(task => task.runs)
  for (const run of all) assert.equal(run.runningService?.version,second.service!.version)
  assert.deepEqual(all.find(r => r.id === a.id)!.releases!.map(r => [r.id,r.relation]),[[repeat.id,'current'],[first.id,'older']])
  assert.equal(all.find(r => r.id === b.id)!.release!.relation,'current')
  assert.deepEqual((await tasks()).find(task => task.id === a.taskId)!.acceptances,accepted)

  await t.test('桌面与手机从 A 的两次回执辨认沿用的 B 版本和旧版', async () => {
    const browser = await chromium.launch({ channel: 'chrome', executablePath: process.env.CHROME })
    try {
      for (const width of [1280,375]) {
        const page = await browser.newPage({ viewport:{ width, height:812 } })
        await page.goto(`${url}/#desk/${a.taskId}/${a.id}`)
        const choices = page.getByLabel('选择上线记录')
        const status = page.getByLabel('上线状态')
        await choices.selectOption(first.id)
        assert.match(await status.innerText(),/历史旧版/)
        await choices.selectOption(repeat.id)
        assert.match(await status.innerText(),/当前运行中/)
        assert.ok((await status.innerText()).includes(`沿用工作 #${b.taskId}`))
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      }
    } finally { await browser.close() }
  })

  await t.test('排队、预检失败和切换失败自动恢复均不替换运行版本', async () => {
    const c = await deliver('C')
    const submit = () => request(`/tasks/${c.taskId}/release`, { runId:c.id, revision:c.revision, requestId:crypto.randomUUID() })
    const dirty = join(project,'unrelated.txt')
    writeFileSync(dirty,'uncommitted')
    await submit()
    const failed = await wait(c.id,r => r.release?.status === 'failed')
    assert.equal(failed.runningService?.version,second.service!.version)
    rmSync(dirty)
    const { releaseId } = await submit()
    const queued = await wait(c.id,r => r.release?.id === releaseId)
    assert.equal(queued.runningService?.version,second.service!.version)
    const restored = await wait(c.id,r => r.release?.status === 'rolled_back')
    assert.equal(restored.runningService?.version,second.service!.version)
    assert.ok(restored.releases!.every(attempt => !attempt.service && !attempt.relation))
    assert.equal(await probe(),'AB')
  })

  await t.test('历史材料损坏不能推断新旧；运行资源变化后不沿用旧回执', async () => {
    const history = async () => (await tasks()).find(task => task.id === a.taskId)!.runs[0]
    writeFileSync(join(project,'.scratch/service-versions',first.service!.version + '.json.gz'),'damaged')
    assert.deepEqual((await history()).releases!.map(r => r.relation),['current','unknown'])
    appendFileSync(join(project,'dist/app.js'),'\n// changed outside release\n')
    assert.match(await (await fetch(url + '/app.js')).text(),/changed outside release/)
    assert.equal((await history()).runningService,undefined)
    await stop(); await start()
    assert.deepEqual((await history()).releases!.map(r => r.relation),['unknown','unknown'])
  })
})
