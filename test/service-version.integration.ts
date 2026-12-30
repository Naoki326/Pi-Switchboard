import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import type { Run, Task } from '../src/model.ts'
import { simulator } from './provider.ts'

// This checkout runs its own real single writer, worker, browser preflight and
// replacement servers. The probe reports modules loaded by that process.
async function labServer(t: TestContext, localPush = false) {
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
  if (localPush) {
    // In the disposable server only, bind the transport to a local bare repo.
    // Keep the real isolated Git, refspec, parent checks and retry queue.
    const adapter = join(project,'src/release-remote.ts')
    writeFileSync(adapter,readFileSync(adapter,'utf8').replace(/^const ssh = .*$/m,"const ssh = resolve('.scratch/local.git')")
      .replace('const child = execFile(file,',`if (file !== 'git' || args.some(a => /github\\.com/.test(a))) throw Error('only local Git')
  const child = execFile(file,`))
  }
  const server = join(project,'src/server.ts')
  writeFileSync(server,`import { writeFileSync, appendFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import a from './featureA.ts'
import b from './featureB.ts'
import c from './featureC.ts'
` + readFileSync(server,'utf8').replace('const server = app.listen',`
if (probation && (c || (b && existsSync('.scratch/reject-combination')))) process.exit(1)
if (a && !b && db.prepare("SELECT 1 FROM tasks WHERE goal='新版数据' AND archivedAt IS NULL").get()) throw Error('旧软件无法读取新版数据')
if (restoring && process.env.PORT === '0' && existsSync('.scratch/hold')) {
  writeFileSync('.scratch/checking','')
  while (existsSync('.scratch/hold')) await delay(50)
}
if (restoring && process.env.PORT !== '0') {
  if (!b && existsSync('.scratch/fail-target')) process.exit(1)
  if (b && existsSync('.scratch/fail-recovery')) process.exit(1)
  if (b && existsSync('.scratch/no-proof')) appendFileSync(join(runtime,'dist/app.js'),'// unverified')
}
app.get('/pid', (_, res) => res.json(process.pid))
app.get('/probe', (_, res) => res.json(a+b+c))
setInterval(() => { if (existsSync('.scratch/stop')) process.exit(0) }, 100).unref()
const server = app.listen`))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, encoding: 'utf8' }).trim()
  git('init','-qb','master')
  git('config','user.name','Local')
  git('config','user.email','local@example.invalid')
  git('config','core.autocrlf','false')
  git('add','.')
  git('commit','-qm','base')
  git('init','--bare','-q','.scratch/local.git')
  git('remote','add','origin',join(project,'.scratch/local.git'))
  let url = ''
  async function start() {
    const proc = fork(join(project,'src/server.ts'), { cwd: project, execArgv: [], env: {
      SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
      TEMP: dir, TMP: dir, PI_CODING_AGENT_DIR: lab.agentDir, PORT: url ? new URL(url).port : '0', SWITCHBOARD_DIR: dir,
    } })
    const ready = await Promise.race([once(proc,'message').then(([value]) => value), once(proc,'exit')])
    if (url) assert.equal(ready, url)
    else { assert.match(ready, /^http:\/\/127\.0\.0\.1:\d+$/); url = ready }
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
  const pid = async () => (await fetch(url + '/pid')).json()
  return { project, dir, url, git, request, projectId, agentId, wait, tasks, deliver, publish, pid, probe, stop, start }
}

async function overall(t: TestContext) {
  const server = await labServer(t,true)
  const { projectId, agentId, request, wait, tasks, probe } = server
  const goal = '整体上线验证'
  const { id } = await request('/tasks',{ projectId, goal })
  const root = `/tasks/${id}`
  const { id: child } = await request(root + '/children',{ goal:'隔离发布演练：启用B' })
  async function run(task: number, candidateId?: string) {
    const job = await request(`/tasks/${task}/runs`,{ agentId, candidateId, requestId:crypto.randomUUID() })
    return wait(job.id,r => r.status === 'succeeded')
  }
  const source = await run(child)
  await request(root + '/child-review',{ runId:source.id, requirement:goal, decision:'full', content:'启用B', purpose:'集成', evidence:source.output })
  const combine = (command: string) => request(root + '/candidates',{ command })
  const command = `node --input-type=module -e "import a from './src/featureA.ts'; import b from './src/featureB.ts'; console.log('联合结果', a+b);process.exitCode=Number(a==='changed'||b!=='B')"`
  const selected = await combine(command)
  assert.equal(selected.verification?.code,0,JSON.stringify(selected))
  const parent = await run(id,selected.id)
  assert.equal(parent.revision,selected.tree)
  assert.deepEqual(parent.overall?.gaps,[],JSON.stringify(parent))
  await request(root + '/accept',{ runId:parent.id, revision:parent.revision })
  const accepted = (await tasks()).find(task => task.id === id)!.acceptances
  assert.equal(accepted[0].revision,selected.tree)
  assert.equal(await probe(),'')
  async function plan(expectedId: string | null) {
    const { head,target } = await request(root + '/release-preview/' + parent.id)
    return { expectedId, runId:parent.id, revision:parent.revision, requestId:crypto.randomUUID(), candidate:{ id:selected.id,head,target } }
  }
  const submit = (body: object) => request(root + '/release',body)
  const finish = (releaseId: string) => wait(parent.id,r => r.release?.id === releaseId && !['checking','queued','switching'].includes(r.release.status))
  return { ...server, id, root, parent, selected, source, child, accepted, run, plan, submit, finish }
}

test('整体候选：未绑定推送时也不把宿主未提交文件混进组合', async t => {
  const { dir, project, git, pid, probe, plan, submit, finish } = await overall(t)
  rmSync(join(dir,'release-git.json'))
  const before = await pid(), head = git('rev-parse','HEAD')
  const draft = join(project,'src/featureA.ts')
  writeFileSync(draft,"export default 'changed'\n")
  const result = await finish((await submit(await plan(null))).releaseId)
  assert.equal(result.release!.status,'failed')
  assert.match(result.release!.message,/未提交/)
  assert.match(readFileSync(draft,'utf8'),/changed/)
  assert.equal(await pid(),before)
  assert.equal(await probe(),'')
  assert.equal(git('rev-parse','HEAD'),head)
})

test('整体候选：从父任务交付核对来源与合并目标', async t => {
  const { project, request, wait, url, probe, git, pid, deliver, publish, id, root, parent, selected, source, child, run, plan, submit, finish } = await overall(t)
  const browser = await chromium.launch({ channel:'chrome', executablePath:process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport:{ width:375,height:812 } })
  page.setDefaultTimeout(10000)
  await page.goto(`${url}/#desk/${id}/${parent.id}`)
  const button = (name: string) => page.getByRole('button',{name,exact:true})
  await button('上线此版本').click()
  await run(child)
  const dialog = await page.getByRole('dialog').innerText()
  for (const part of [selected.id.slice(0,8),`子任务 #${child}`,source.id.slice(0,8),selected.tree.slice(0,12),'src/featureB.ts',git('rev-parse','HEAD').slice(0,12)]) assert.ok(dialog.includes(part),dialog)
  const before = await pid()
  const edit = (name: string, value: string) => writeFileSync(join(project,`src/feature${name}.ts`),`export default '${value}'\n`)
  edit('A','changed')
  git('commit','-qam','baseline changed while confirming')
  const send = async () => {
    const response = page.waitForResponse(r => r.url().endsWith(root + '/release'))
    await button('确认上线').click()
    return response
  }
  const stale = await send()
  assert.equal(stale.ok(),false,'不能受理过期目标')
  assert.match(await stale.text(),/基线已变化/)
  assert.equal(await pid(),before)
  assert.equal(await probe(),'')
  const head = git('rev-parse','HEAD')
  await page.getByRole('dialog').getByText(head.slice(0,12)).waitFor()
  const receipt = await send()
  assert.equal(receipt.status(),202,await receipt.text())
  const failed = await finish((await receipt.json()).releaseId)
  assert.equal(failed.release!.status,'failed',failed.release!.message)
  assert.match(failed.release!.message,/联调.*失败/)
  assert.match(failed.release!.verification!.output,/联合结果 changedB/)
  assert.equal(failed.release!.service,undefined)
  assert.equal(await pid(),before)
  assert.equal(await probe(),'')
  assert.equal(git('rev-parse','HEAD'),head)

  edit('B','conflicting')
  git('commit','-qam','conflicting baseline')
  const conflict = await finish((await submit(await plan(null))).releaseId)
  assert.equal(conflict.release!.status,'conflict',conflict.release!.message)
  assert.match(conflict.release!.message,/featureB/)
  assert.equal((await request(root + '/candidates/' + selected.id)).tree,selected.tree)
  assert.match(git('show','HEAD:src/featureB.ts'),/conflicting/)
  assert.equal(await pid(),before)
  edit('A',''); edit('B','')
  git('commit','-qam','resolve incompatible baseline')
  const a = await deliver('A')
  const queued = await plan(null)
  const publishing = publish(a,'A')
  await wait(a.id,r => r.release?.status === 'checking')
  const pending = await submit(queued)
  const unrelated = await publishing
  const expired = await finish(pending.releaseId)
  assert.equal(expired.release!.status,'failed')
  assert.match(expired.release!.message,/正式服务已变化/)
  assert.equal(expired.runningService?.releaseId,unrelated.id)
  assert.equal(await probe(),'A')
  const oldPid = await pid()
  const app = join(project,'web/app.tsx')
  const good = readFileSync(app)
  appendFileSync(app,'\nconst broken = ;\n')
  git('commit','-qam','break build after successful experiment')
  const broken = await finish((await submit(await plan(unrelated.id))).releaseId)
  assert.equal(broken.release!.status,'failed')
  assert.equal(broken.release!.verification!.code,0)
  assert.match(broken.release!.message,/未上线.*构建/)
  assert.equal(broken.runningService?.releaseId,unrelated.id)
  assert.equal(await pid(),oldPid)
  writeFileSync(app,good)
  git('commit','-qam','fix build')
  const inFlight = await submit(await plan(unrelated.id))
  await wait(parent.id,r => r.release?.id === inFlight.releaseId && !!r.release?.verification)
  const draft = join(project,'src/featureB.ts')
  edit('B','draft')
  const superseded = await finish(inFlight.releaseId)
  assert.equal(superseded.release!.status,'failed',superseded.release!.message)
  assert.match(superseded.release!.message,/变化/)
  assert.match(readFileSync(draft,'utf8'),/draft/)
  assert.equal(await pid(),oldPid)
  assert.equal(await probe(),'A')
})

test('上线沿用实际监听端口和宿主网关路径，切换前后都核对登录保护', async t => {
  const { dir, request, wait, deliver, probe, pid } = await labServer(t, true)
  rmSync(join(dir, 'release-git.json'))
  const seen: string[] = []
  const gateway = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`)
    res.writeHead(401).end()
  }).listen(0, '127.0.0.1')
  t.after(() => { gateway.close() })
  await once(gateway, 'listening')
  const address = gateway.address()
  assert.ok(address && typeof address !== 'string')
  const path = `/test/${crypto.randomUUID()}/`
  writeFileSync(join(dir, 'release-gateway.json'), JSON.stringify({ entry: `http://localhost:${address.port}${path}` }))
  const before = await pid()
  const a = await deliver('A')
  const { releaseId } = await request(`/tasks/${a.taskId}/release`, { runId:a.id, revision:a.revision, requestId:crypto.randomUUID() })
  const result = await wait(a.id, r => r.release?.id === releaseId && !['queued','checking','switching'].includes(r.release!.status))
  assert.equal(result.release!.status, 'succeeded', result.release!.message)
  assert.notEqual(await pid(), before)
  assert.equal(await probe(), 'A')
  assert.deepEqual(seen, [`HEAD ${path}`, `HEAD ${path}`])
})

test('普通首次上线失败：恢复进程可访问但没有原服务快照，运行版本待核实', async t => {
  const { request, wait, deliver, probe, pid, project } = await labServer(t, true)
  const before = await pid()
  const c = await deliver('C')
  const { releaseId } = await request(`/tasks/${c.taskId}/release`, { runId:c.id, revision:c.revision, requestId:crypto.randomUUID() })
  const result = await wait(c.id, r => r.release?.id === releaseId && ['failed','rolled_back'].includes(r.release!.status))
  assert.notEqual(await pid(), before, readFileSync(join(project, '.scratch/releases', releaseId, 'release.log'), 'utf8'))
  assert.equal(await probe(), '')
  assert.equal(result.runningService, undefined)
  assert.equal(result.release!.status, 'failed', result.release!.message)
  assert.match(result.release!.message, /恢复.*待核实/)
})

test('整体候选：切换失败且恢复进程不再是原服务时不能声称已恢复', async t => {
  const { project, git, deliver, publish, probe, plan, submit, finish } = await overall(t)
  const a = await publish(await deliver('A'),'A')
  writeFileSync(join(project,'src/featureA.ts'),"export default 'A2'\n")
  git('commit','-qam','newer baseline on disk only')
  const head = git('rev-parse','HEAD')
  assert.equal(await probe(),'A')
  writeFileSync(join(project,'.scratch/reject-combination'),'')
  const result = await finish((await submit(await plan(a.id))).releaseId)
  assert.equal(result.release!.status,'failed',result.release!.message)
  assert.match(result.release!.message,/恢复.*待核实/)
  assert.equal(result.runningService,undefined)
  assert.equal(result.release!.service,undefined)
  assert.equal(await probe(),'A2')
  assert.equal(git('rev-parse','HEAD'),head)
})

test('整体候选：保留已上线的 A，切换失败恢复，复验 AB 实际生效，单独重试本地推送', async t => {
  const { project, url, git, wait, tasks, deliver, publish, pid, probe, id, parent, selected, plan, submit, finish, accepted, stop, start } = await overall(t)
  const a = await publish(await deliver('A'),'A')
  const base = git('rev-parse','master')
  assert.equal(base,a.git!.commit)
  git('push','-q',join(project,'.scratch/local.git'),'master:master')
  const remote = (...args: string[]) => git('--git-dir=.scratch/local.git',...args)
  const flag = join(project,'.scratch/reject-combination')
  writeFileSync(flag,'')
  const recovery = await finish((await submit(await plan(a.id))).releaseId)
  assert.equal(recovery.release!.status,'rolled_back',recovery.release!.message)
  assert.equal(recovery.release!.service,undefined)
  assert.equal(recovery.runningService?.releaseId,a.id)
  assert.equal(await probe(),'A')
  assert.equal(git('rev-parse','master'),base)
  assert.equal(remote('rev-parse','master'),base)
  rmSync(flag)
  const hook = join(project,'.scratch/local.git/hooks/pre-receive')
  writeFileSync(hook,'#!/bin/sh\nexit 1\n',{mode:0o755})
  const body = await plan(a.id)
  const { releaseId } = await submit(body)
  assert.equal((await submit(body)).releaseId,releaseId)
  const published = (await finish(releaseId)).release!
  assert.equal(published.status,'succeeded',published.message)
  assert.equal(published.verification!.candidateId,selected.id)
  assert.equal(published.verification!.target,body.candidate.target)
  assert.equal(published.verification!.head,base)
  assert.equal(published.verification!.code,0)
  assert.match(published.verification!.output,/联合结果 AB/)
  assert.doesNotMatch(selected.verification.output,/联合结果 AB/)
  assert.equal(published.relation,'current')
  const commit = published.git!.commit
  assert.equal(git('rev-parse','master'),commit)
  assert.equal(git('rev-list','--parents','-1','master'),`${commit} ${base}`)
  assert.equal(git('diff','--name-only',base,commit),'src/featureB.ts')
  assert.equal(await probe(),'AB')
  const failed = await wait(parent.id,r => r.release?.git?.state === 'failed')
  assert.match(failed.release!.git!.message,/推送 master 失败/)
  assert.equal(failed.release!.git!.pushed,false)
  assert.equal(remote('rev-parse','master'),base)
  const serving = await pid()
  git('commit','--allow-empty','-qm','do not push this')
  rmSync(hook)
  const browser = await chromium.launch({ channel:'chrome', executablePath:process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(12000)
  await page.goto(`${url}/#desk/${id}/${parent.id}`)
  const status = page.getByLabel('上线状态')
  await status.getByText(/合并后联调通过/).click()
  assert.match(await status.innerText(),/联合结果 AB/)
  await page.getByRole('button',{name:'重试 Git 后续操作'}).click()
  await page.getByLabel('Git 交付与推送').getByText('已推送',{exact:true}).waitFor()
  assert.equal(remote('rev-parse','master'),commit)
  assert.equal(remote('rev-list','--count',base+'..master'),'1')
  assert.match(remote('show','master:src/featureB.ts'),/'B'/)
  assert.notEqual(git('rev-parse','master'),commit)
  assert.equal(await pid(),serving)
  assert.equal(await probe(),'AB')
  await stop(); await start()
  assert.equal((await submit(body)).releaseId,releaseId)
  const list = await tasks(), task = list.find(task => task.id === id)!
  assert.deepEqual(task.acceptances,accepted)
  assert.equal(task.runs[0].releases!.length,2)
  assert.equal(task.runs[0].runningService?.version,published.service!.version)
  assert.equal(task.runs[0].release!.git!.pushed,true)
  assert.equal(await probe(),'AB')
})

test('跨工作核对真实服务：A、B、重复 A，远端失败不改变运行版本', async t => {
  const { project, url, git, request, wait, tasks, deliver, publish, pid, probe, stop, start } = await labServer(t)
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

  const rollback = (expectedId = repeat.id, requestId = crypto.randomUUID()) => request(`/tasks/${a.taskId}/rollback`, {
    expectedId, requestId, rollbackId:first.id, runId:a.id, revision:a.revision,
  })
  const flag = (name: string) => join(project,'.scratch',name)
  const terminal = (id: string) => wait(a.id,r => r.release?.id === id && !['queued','checking','switching'].includes(r.release.status))
  async function until(ready: () => boolean) {
    const deadline = Date.now()+30000
    while (!ready()) { assert.ok(Date.now()<deadline,'未收到预期的切换证据'); await delay(100) }
  }
  await t.test('当前已变化、数据不兼容、确认后快照丢失均保留原进程', async () => {
    const before = await pid()
    await assert.rejects(rollback(second.id),/变化/)
    const later = await request('/tasks',{goal:'新版数据'})
    const incompatible = await terminal((await rollback()).releaseId)
    assert.match(incompatible.release!.message,/兼容性/)
    assert.equal(incompatible.release!.status,'failed')
    await request(`/tasks/${later.id}/archive`,{archived:true})
    const path = flag('service-versions/' + first.service!.version + '.json.gz')
    writeFileSync(flag('hold'),'')
    const pending = await rollback()
    await until(() => existsSync(flag('checking')))
    renameSync(path,path+'.missing')
    rmSync(flag('hold'))
    const failed = await terminal(pending.releaseId)
    assert.match(failed.release!.message,/快照缺失/)
    assert.equal(failed.release!.status,'failed')
    await assert.rejects(rollback(),/快照缺失/)
    renameSync(path+'.missing',path)
    assert.equal(await pid(),before)
    assert.equal(await probe(),'AB')
  })
  await t.test('主动回退切换失败，核实原服务后才记录自动恢复', async () => {
    writeFileSync(flag('fail-target'),'')
    const result = await terminal((await rollback()).releaseId)
    assert.equal(result.release!.status,'rolled_back',result.release!.message)
    assert.match(result.release!.message,/主动回退.*失败.*自动恢复/)
    assert.equal(result.runningService?.releaseId,repeat.id)
    assert.equal(await probe(),'AB')
    rmSync(flag('fail-target'))
  })
  for (const fault of ['fail-recovery','no-proof']) await t.test(`自动恢复${fault === 'fail-recovery' ? '失败' : '无法核实'}，重启仍保留事故回执`, async () => {
    const file = join(project,'dist/app.js'), original = readFileSync(file)
    writeFileSync(flag('fail-target'),'')
    writeFileSync(flag(fault),'')
    const { releaseId } = await rollback()
    const log = flag(`releases/${releaseId}/release.log`)
    await until(() => existsSync(log) && /自动恢复失败|自动恢复结果无法核实/.test(readFileSync(log,'utf8')))
    rmSync(flag('fail-target')); rmSync(flag(fault))
    await start()
    const result = await terminal(releaseId)
    assert.equal(result.release!.status,'failed')
    assert.match(result.release!.message,/主动回退.*失败/)
    assert.match(result.release!.message,fault === 'fail-recovery' ? /自动恢复失败/ : /自动恢复结果无法核实/)
    assert.equal(result.release!.service,undefined)
    if (fault === 'no-proof') {
      assert.equal(result.runningService,undefined)
      await stop(); writeFileSync(file,original); await start()
    }
    assert.equal(await probe(),'AB')
  })
  await t.test('选择 A 首次记录回退完整软件，重启保留数据、历史，仍可从正式分支上线', async () => {
    const head = git('rev-parse','HEAD')
    const later = await request('/tasks',{ goal:'后来新增的工作' })
    const browser = await chromium.launch({ channel:'chrome', executablePath:process.env.CHROME })
    try {
      const page = await browser.newPage({ viewport:{ width:375, height:812 } })
      page.setDefaultTimeout(10000)
      await page.goto(`${url}/#desk/${a.taskId}/${a.id}`)
      await page.getByLabel('选择上线记录').selectOption(first.id)
      await page.getByRole('button',{name:'回退服务',exact:true}).click()
      const dialog = await page.getByRole('dialog').innerText()
      for (const part of [first.service!.version.slice(0,12),repeat.service!.version.slice(0,12),`工作 #${b.taskId}`]) assert.ok(dialog.includes(part),dialog)
      const post = page.waitForResponse(r => r.url().endsWith('/rollback'))
      await page.getByRole('button',{name:'确认回退服务'}).click()
      const response = await post
      assert.equal(response.status(),202,await response.text())
      const { releaseId } = await response.json()
      const { requestId } = response.request().postDataJSON()
      assert.equal((await rollback(repeat.id,requestId)).releaseId,releaseId)
      const queued = await request(`/tasks/${b.taskId}/release`,{runId:b.id,revision:b.revision,expectedId:repeat.id,requestId:crypto.randomUUID()})
      const result = await terminal(releaseId)
      assert.equal(result.release!.status,'succeeded',result.release!.message)
      assert.equal(result.release!.git,undefined)
      assert.equal(await probe(),'A')
      await page.getByLabel('上线状态').getByText('回退成功',{exact:true}).waitFor()
      const stale = await wait(b.id,r => r.release?.id === queued.releaseId && r.release?.status === 'failed')
      assert.match(stale.release!.message,/正式服务已变化/)
      await stop(); await start()
      assert.equal((await rollback(repeat.id,requestId)).releaseId,releaseId)
      assert.equal(await probe(),'A')
      const list = await tasks()
      assert.equal(list.find(t => t.id === later.id)?.goal,'后来新增的工作')
      const task = list.find(t => t.id === a.taskId)!
      assert.deepEqual(task.acceptances,accepted)
      assert.deepEqual(task.runs[0].releases!.filter(r => r.service).map(r => [r.id,r.relation]),[[releaseId,'current'],[repeat.id,'newer'],[first.id,'current']])
      assert.equal(list.find(t => t.id === b.taskId)!.runs[0].releases!.find(r => r.id === second.id)!.relation,'newer')
      assert.equal(git('rev-parse','HEAD'),head)
      assert.equal(git('status','--porcelain'),'')
      assert.equal(git('--git-dir=.scratch/local.git','for-each-ref'),'')
    } finally { await browser.close() }
    await publish(b,'AB')
  })

  await t.test('历史材料损坏不能推断新旧；运行资源变化后不沿用旧回执', async () => {
    const history = async () => (await tasks()).find(task => task.id === a.taskId)!.runs[0]
    writeFileSync(join(project,'.scratch/service-versions',first.service!.version + '.json.gz'),'damaged')
    assert.equal((await history()).releases!.find(r => r.id === first.id)!.relation,'unknown')
    appendFileSync(join(project,'dist/app.js'),'\n// changed outside release\n')
    assert.match(await (await fetch(url + '/app.js')).text(),/changed outside release/)
    assert.equal((await history()).runningService,undefined)
    await stop(); await start()
    assert.ok((await history()).releases!.filter(r => r.service).every(r => r.relation === 'unknown'))
  })
})
