import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { Activity } from '../src/model.ts'
import { launch, prepare, waitRun } from './fixture.ts'

const target = { skip: process.platform !== 'darwin', timeout: 30000 }

async function delegate(t: TestContext, failure?: 'storage' | 'sandbox') {
  const root = await mkdtemp(join(tmpdir(), 'delegation-'))
  const dir = join(root, 'board')
  // Keep the actual Node keeper and Seatbelt probe; fail runtime setup only in this server.
  const preload = failure === 'sandbox'
    ? new URL('data:text/javascript,process.env.SWITCHBOARD_MAC_BROWSERS=process.env.HOME+"/missing-browsers"')
    : undefined
  const app = await launch(dir, { preload })
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }) })
  const file = join(app.project, 'message.txt')
  await writeFile(file, '起点')
  const { projectId, agentId } = await prepare(app)
  await app.request('/tasks', { goal: '核对副本读写', projectId })
  if (failure === 'storage') await writeFile(join(dir, 'development'), 'not a directory')
  const { id } = await app.request('/tasks/1/runs', { requestId: 'probe', agentId })
  const run = await waitRun(app, id, r => r.status === 'failed' || r.status === 'succeeded')
  const report = await app.request(`/runs/${id}/report`)
  assert.equal(await readFile(file, 'utf8'), '起点')
  const events: Activity[] = report.events
  return { run, report, events, dir }
}

test('工作台委派：文件工具和命令看到相同的起点及彼此修改，报告保留交付差异', target, async t => {
  const { run, events, report, dir } = await delegate(t)
  assert.equal(run.status, 'succeeded', run.error ?? '')
  const requests = await readFile(join(dir, 'requests.jsonl'), 'utf8')
  assert.ok(requests.includes('page.sock') && requests.includes('CHROME'), 'Mac 委派应说明本副本页面与浏览器入口')
  assert.ok(run.deliveryCommit)
  assert.deepEqual(events.map(e => e.tool), ['read', 'bash', 'edit', 'bash', 'read', 'submit_delivery'])
  assert.ok(events.every(e => !e.failed), JSON.stringify(events))
  assert.deepEqual(events.filter(e => e.tool === 'bash').map(e => e.exitCode), [0, 0])
  assert.deepEqual([0, 1, 3, 4].map(i => events[i].result.trim()), ['起点', '起点', '工具修改', '工具修改+shell'])
  assert.deepEqual(report.changes.files, ['message.txt'])
  assert.match(report.changes.patch, /\+工具修改\+shell/)
})

for (const failure of ['storage', 'sandbox'] as const) {
  test(`工作台委派：${failure} 启动失败保留原因，不运行工具也不回退宿主`, target, async t => {
    const { run, events, dir } = await delegate(t, failure)
    assert.equal(run.status, 'failed')
    assert.match(run.error ?? '', failure === 'storage' ? /APFS 存储失败.*(?:EEXIST|ENOTDIR)/ : /沙盒初始化失败.*ENOENT.*missing-browsers/)
    assert.deepEqual(events, [])
    assert.equal(await readFile(join(dir, 'requests.jsonl'), 'utf8'), '')
    if (failure === 'sandbox') assert.deepEqual(await readdir(join(dir, 'development')), [])
  })
}
