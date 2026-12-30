import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import test from 'node:test'
import { openWorkspace } from '../src/development.ts'
import { imageType } from '../src/report-image.ts'
import { launch, prepare, waitRun } from './fixture.ts'

const mac = { skip: process.platform !== 'darwin', timeout: 45000 }

test('工作台回环委派，按交付 Run 和相对路径读取实际中文截图', mac, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'web-'))
  const app = await launch(dir)
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }) })
  const { projectId, agentId } = await prepare(app, process.cwd())
  const task = await app.request('/tasks', { goal: '核对原生网页截图', projectId })
  const { id } = await app.request(`/tasks/${task.id}/runs`, { requestId: 'preview', agentId })
  const run = await waitRun(app, id, r => r.status === 'succeeded')
  const report = await app.request(`/runs/${id}/report`)
  assert.ok(run.deliveryCommit, JSON.stringify(report.events).slice(0, 1500))
  assert.deepEqual(report.changes.files, ['evidence/preview.png'])
  const response = await fetch(`${app.url}/api/runs/${id}/image?path=evidence/preview.png`)
  assert.equal(response.status, 200)
  const bytes = Buffer.from(await response.arrayBuffer())
  assert.equal(imageType(bytes), 'image/png')
  if (process.env.SB81_IMAGE) await writeFile(process.env.SB81_IMAGE + '.delivery.png', bytes)
})

test('工作区浏览器点击本次页面，中文截图可从指定版本按成果相对路径取回', mac, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'preview-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const box = await openWorkspace(dir, crypto.randomUUID(), process.cwd())
  t.after(box.close)
  const file = 'evidence/preview.png'
  const result = await box.command(`node test/macos-preview.mjs`, undefined, 12)
  assert.equal(result.code, 0, result.text)
  t.diagnostic(result.text)
  const png = await box.readFile(file)
  assert.equal(imageType(png), 'image/png')
  const revision = await box.snapshot()
  assert.deepEqual(revision.files, [file])
  await box.close()
  const review = await openWorkspace(dir, crypto.randomUUID(), process.cwd(), revision)
  t.after(review.close)
  assert.deepEqual(await review.readFile(file), png)
  if (process.env.SB81_IMAGE) await writeFile(process.env.SB81_IMAGE, png)
})

test('浏览器不能访问宿主和邻居；停止一个页面及浏览器后另一副本仍可交互', mac, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'web-'))
  const marker = join(dir, 'login')
  await writeFile(marker, 'host-only')
  let hits = 0
  const host = createServer((_, res) => { hits++; res.end('host') })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  t.after(async () => { host.close(); await rm(dir, { recursive: true, force: true }) })
  const address = host.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}/`
  assert.equal(await (await fetch(url)).text(), 'host')
  const left = await openWorkspace(dir, crypto.randomUUID(), process.cwd())
  t.after(left.close)
  const right = await openWorkspace(dir, crypto.randomUUID(), process.cwd(), await left.snapshot())
  t.after(right.close)
  const control = new AbortController()
  t.after(() => control.abort())
  let log = ''
  const pending = left.command('node test/macos-preview.mjs hold', control.signal, 18, data => { log += data })
  const stopped = assert.rejects(pending, { name: 'AbortError' })
  stopped.catch(() => {})
  try {
    for (let i = 0; i < 100 && !log.includes('READY:'); i++) await delay(50)
    const match = /READY:(\d+),(\d+)/.exec(log)
    assert.ok(match, log)
    const pids = match.slice(1).map(Number)
    for (const pid of pids) process.kill(pid, 0)
    const peer = (await left.command('pwd')).text.trim() + '/page.sock'
    await right.write('targets.json', JSON.stringify({ peer, url, marker }))
    const result = await right.command('node test/macos-preview.mjs deny', undefined, 10)
    assert.equal(result.code, 0, result.text)
    assert.match(result.text, /DENIED/)
    assert.equal(hits, 1)
    control.abort()
    await stopped
    for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    t.diagnostic(`${result.text} stopped ${pids}`)
    const again = await right.command('node test/macos-preview.mjs', undefined, 10)
    assert.equal(again.code, 0, again.text)
  } finally { control.abort(); await pending.catch(() => {}) }
})
