import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { saveSoftware } from '../src/service-version.ts'
import type { Release, Task } from '../src/model.ts'
import { revision } from './artifact-fixture.ts'
import { historicalDeliveries } from './historical-deliveries.ts'
import { choices, progress } from './delivery-fixture.ts'
import { launch } from './fixture.ts'
import { simulator } from './provider.ts'

test('隔离切换 A、B、再次 A、回退 A：查询和现场按实际服务快照核对，不按同树交付或推送猜测', async t => {
  mkdirSync('.scratch', { recursive: true })
  const project = mkdtempSync(resolve('.scratch/delivery-'))
  const dir = join(project, '.switchboard')
  const app = await launch(dir)
  const { reading, latest } = await choices({ ...app, project }).finally(app.close)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const lab = await simulator(join(project, '.scratch/lab'))
  t.after(lab.close)
  let stop = async () => {}
  t.after(async () => {
    await stop()
    rmSync(project, { recursive: true, maxRetries: 5 })
  })
  const db = new DatabaseSync(join(dir, 'board.sqlite'))
  const other = crypto.randomUUID()
  db.prepare(`INSERT INTO runs(id,requestId,taskId,executor,agentId,status,startedAt,endedAt,revision,cwd,access)
    SELECT ?,?,1,executor,agentId,status,startedAt,endedAt,revision,cwd,access FROM runs WHERE id=?`).run(other, other, reading)
  historicalDeliveries(db, [other])
  const files = ['package.json','package-lock.json']
  for (const name of ['src','dist','test',...files]) {
    cpSync(name, join(project, name), { recursive: true })
  }
  // These temporary servers have no supervisor after committing the switch.
  const server = join(project, 'src/server.ts')
  writeFileSync(server, readFileSync(server, 'utf8').replace("} else process.on('disconnect', async", "}\nprocess.on('disconnect', async"))
  const source = new Map<string, { data: Buffer; mode: number }>()
  for (const dir of ['src','test']) files.push(...readdirSync(join(project,dir)).map(n => dir + '/' + n))
  for (const name of files) {
    const file = join(project, name)
    source.set(name, { data: readFileSync(file), mode: statSync(file).mode & 0o777 })
  }
  let url = '', previousId: string | undefined
  async function request(path: string, body?: object) {
    const response = await fetch(url + '/api' + path, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    assert.ok(response.ok, response.statusText)
    return response.json()
  }
  // Supply the worker's switch request and Git receipt, not service_switches or relation.
  // The actual server must load the files, verify them and acknowledge each switch.
  async function change(runId: string, marker: string, rollback?: { id: string; version: string }) {
    await stop()
    const id = crypto.randomUUID()
    db.prepare(`INSERT INTO releases(id,requestId,runId,revision,status,message,updatedAt,rollbackId)
      VALUES (?,?,?,?,'switching','',?,?)`).run(id, id, runId, revision.tree, new Date().toISOString(), rollback?.id ?? null)
    let root = project
    if (rollback) {
      execFileSync(process.execPath, ['--input-type=module','-e', `import { restoreSoftware } from './src/service-version.ts'; restoreSoftware('${id}','${rollback.version}')`], { cwd: project })
      root = join(project,'.scratch/service-runtimes',id)
    } else writeFileSync(join(project,'dist/marker.txt'), marker)
    const version = rollback?.version ?? saveSoftware(project, source, join(project,'dist'))
    const proc = fork(join(root, 'src/server.ts'), { cwd: project, execArgv: [], env: {
      SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
      TEMP: dir, TMP: dir, PI_CODING_AGENT_DIR: lab.agentDir, PORT: '0', SWITCHBOARD_DIR: dir,
      SWITCHBOARD_RELEASE: id, SWITCHBOARD_ROLLBACK: rollback ? '1' : undefined,
    } })
    const exit = once(proc, 'exit')
    stop = async () => { if (proc.connected) proc.disconnect(); assert.equal((await exit)[0], 0) }
    const receive = async () => (await Promise.race([once(proc, 'message'), exit]))[0]
    const start = await receive()
    url = rollback ? start.rollbackUrl : start
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/)
    const pushed = !previousId
    proc.send({ status: 'succeeded', message: '切换内部备注', software: { previousId, version }, git: rollback ? undefined : {
      commit: pushed ? 'a'.repeat(40) : 'c'.repeat(40), pushed, state: pushed ? 'pushed' : 'failed', message: '私有错误',
      repo: 'local/test', branch: 'main', steward: '北辰' } })
    assert.equal(await receive(), 'committed')
    assert.equal(await (await fetch(url + '/marker.txt')).text(), marker)
    previousId = id
    return { id, version, root }
  }
  try {
    const first = await change(reading, 'A')
    const second = await change(other, 'AB')
    const query = () => progress(request, 2, reading)
    const history = (result: Awaited<ReturnType<typeof query>>): Release[] => result.runs.find((r: { id: string }) => r.id === reading).releases
    const b = await query()
    assert.equal(b.runningService?.releaseId, second.id)
    assert.equal(b.runningService.taskId, 1)
    assert.equal(history(b)[0].relation, 'older')
    assert.equal(b.latestDeliveryRunId, latest)
    assert.match(b.summary, /最新交付还没有成功上线记录/)
    assert.doesNotMatch(JSON.stringify(b), /切换内部备注|私有错误/)
    const repeat = await change(reading, 'AB')
    const again = await query()
    assert.equal(again.runningService.releaseId, repeat.id)
    assert.deepEqual(history(again).map(r => [r.id, r.relation, r.git?.pushed, r.git?.state]),
      [[repeat.id, 'current', false, 'failed'], [first.id, 'older', true, 'pushed']])
    const back = await change(reading, 'A', first)
    const before: Task[] = await request('/tasks')
    const restored = await query()
    assert.equal(restored.runningService.releaseId, back.id)
    assert.equal(restored.runningService.version, first.version)
    assert.deepEqual(history(restored).map(r => [r.id, r.rollbackId, r.relation, r.git?.commit]),
      [[back.id, first.id, 'current', undefined], [repeat.id, undefined, 'newer', 'c'.repeat(40)], [first.id, undefined, 'current', 'a'.repeat(40)]])
    assert.match(restored.summary, /回退/)
    for (const width of [1360, 360]) {
      const page = await browser.newPage({ viewport: { width, height: 812 }, hasTouch: width === 360 })
      page.setDefaultTimeout(5000)
      const writes: string[] = []
      page.on('request', r => { if (r.method() !== 'GET') writes.push(r.url()) })
      await page.goto(`${url}/#desk/2/${reading}`)
      const status = page.getByRole('status', { name: '上线状态' })
      const git = page.getByRole('region', { name: 'Git 交付与推送' })
      assert.match(await status.innerText(), /当前运行中/)
      assert.match(await git.innerText(), /回退服务不修改 Git/)
      await page.getByLabel('选择上线记录').selectOption(repeat.id)
      assert.match(await status.innerText(), /后来的版本/)
      assert.ok((await status.innerText()).includes(first.version.slice(0,12)))
      assert.match(await git.innerText(), /cccccccc[\s\S]*未推送/)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      const letter = (await request('/mail')).find((m: { answer: string }) => m.answer?.includes(back.id))
      await page.goto(`${url}/#mail/${letter.id}`)
      const card = await page.locator('.mail-work').innerText()
      assert.ok(card.includes('当前运行') && card.includes(first.version.slice(0,12)), card)
      assert.match(card, /回退/)
      assert.deepEqual(writes, [])
      await page.close()
    }
    assert.deepEqual(await request('/tasks'), before)
    appendFileSync(join(back.root,'dist/app.js'),'// changed')
    const changed = await query()
    assert.ok(!changed.runningService)
    assert.ok(history(changed).every(r => r.relation === 'unknown'))
    assert.match(changed.summary, /版本关系待核实/)
  } finally { db.close() }
})
