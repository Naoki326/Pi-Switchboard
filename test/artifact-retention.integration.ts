import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import type { Task } from '../src/model.ts'
import { sha } from './artifact-baseline.ts'
import { hallFiles } from './artifact-hall.ts'
import { assertRejectsResourceSchema } from './obsolete-server.ts'
import { serve, waitRun } from './fixture.ts'

type App = Awaited<ReturnType<typeof serve>>
const previous = 'b194b947ab436342bffa69c32e3d27b26431d733'

async function oldProgram(root: string): Promise<typeof import('./fixture.ts')> {
  const cwd = join(root, 'previous')
  mkdirSync(cwd)
  const archive = execFileSync('git', ['archive', previous, 'package.json', 'src', 'test'], {
    timeout: 10000, maxBuffer: 16 * 1024 * 1024,
  })
  execFileSync('tar', ['-xf', '-'], { cwd, input: archive, timeout: 10000 })
  return import(pathToFileURL(join(cwd, 'test/fixture.ts')).href)
}

function edition(title: string, files: Map<string, Buffer>) {
  const paths: Record<string, string> = {}
  const assets = Array.from(files, ([path, data], i) => {
    const id = 'file-' + i
    paths[id] = path
    return { id, mediaType: path.endsWith('.png') ? 'image/png' : 'text/plain', byteLength: data.length,
      digest: sha(data), caption: path, relation: 'work' }
  })
  const sections = [{ id: 'body', title: '正文', blocks: [{ id: 'line', kind: 'text', text: title + '的正文' }] },
    { id: 'files', title: '原件', blocks: assets.map(a => ({ id: a.id, kind: 'file', assetId: a.id, name: a.caption })) }]
  const draft = { formatVersion: 1, title, sections, assets }
  return { draft, paths, files, digest: sha(JSON.stringify(draft)) }
}

// Reply only to the two new runs. The server calls its own Pi tools against the actual workspaces.
async function writingLab(t: TestContext, agentDir: string, first: ReturnType<typeof edition>, second: ReturnType<typeof edition>) {
  const script = [
    ['prepare_artifact', { draft: first.draft, paths: first.paths }],
    ['submit_delivery', { report: '初稿执行说明', evidence: '逐件核对原快照附件' }], ['初稿执行说明'],
    ['prepare_artifact', { draft: second.draft, paths: second.paths }],
    ['deliver_feedback', { kind: 'report', evidence: '已核对附件', artifact: '修订执行说明' }], ['已交回'],
  ] as const
  let turn = 0
  const lab = createServer((req, res) => {
    req.resume()
    if (req.method === 'HEAD') return res.writeHead(204).end()
    const step = script[turn++]
    if (!step) return res.writeHead(400).end()
    const [name, args] = step
    const delta = args ? { tool_calls: [{ index: 0, id: 'call_' + turn, type: 'function',
      function: { name, arguments: JSON.stringify(args) } }] } : { content: name }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const chunk = (delta: object, finish_reason: string | null) => res.write('data: ' + JSON.stringify({
      id: 'chatcmpl-' + turn, object: 'chat.completion.chunk', model: 'scout', created: 1,
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n')
    chunk({ role: 'assistant', ...delta }, null)
    chunk({}, args ? 'tool_calls' : 'stop')
    res.end('data: [DONE]\n\n')
  })
  lab.listen(0, '127.0.0.1')
  await once(lab, 'listening')
  t.after(async () => { if (lab.listening) await lab[Symbol.asyncDispose]() })
  const address = lab.address()
  assert.ok(address && typeof address !== 'string')
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { lab: {
    api: 'openai-completions', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'lab', models: [{ id: 'scout' }],
  } } }))
  return lab
}

async function readEdition(app: App, id: string, { draft, digest, files }: ReturnType<typeof edition>) {
  const path = `/runs/${id}/artifact`
  const query = '?taskId=1&digest=' + digest
  const index = await app.request(path + query)
  assert.deepEqual(index, { runId: id, taskId: 1, kind: 'snapshot', digest, title: draft.title,
    sections: draft.sections.map(({ id, title }) => ({ id, title })), assets: draft.assets })
  await Promise.all([
    ...draft.sections.map(async section => {
      assert.deepEqual(await app.request(path + '/sections/' + section.id + query), section)
    }),
    ...draft.assets.map(async asset => {
      const res = await fetch(`${app.url}/api${path}/assets/${asset.id}${query}`)
      assert.equal(res.status, 200)
      assert.ok(Buffer.from(await res.arrayBuffer()).equals(files.get(asset.caption)!), asset.id)
    }),
  ])
}

async function task(app: App): Promise<Task> {
  return (await app.request('/tasks'))[0]
}

async function deliver(app: App, input: object) {
  const { id } = await app.request('/tasks/1/runs', input)
  const run = await waitRun(app, id, r => r.status === 'succeeded' || r.status === 'failed')
  const failure = run.status === 'failed' && (await app.request(`/runs/${id}/report`)).events
    .find((event: { tool: string; failed: number }) => event.tool === 'prepare_artifact' && event.failed)
  assert.equal(run.status, 'succeeded', failure?.result ?? run.error ?? undefined)
  return run
}

test('R8 旧库升级后封存，移走项目并重启，旧程序拒绝副本后仍能恢复', { timeout: 90000 }, async t => {
  mkdirSync('.scratch', { recursive: true })
  const root = mkdtempSync(resolve('.scratch/retention-'))
  let current: App | undefined
  t.after(async () => {
    try { await current?.close() } finally { rmSync(root, { recursive: true, force: true }) }
  })
  const dir = join(root, 'board'), project = join(root, 'project'), copy = join(root, 'copy')
  const agentDir = join(dir, 'pi-config')
  const old = await oldProgram(root)
  const files = hallFiles()
  const first = edition('初稿', files)
  const second = edition('修订', new Map([...files].reverse()))
  for (const [path, bytes] of files) {
    mkdirSync(dirname(join(project, path)), { recursive: true })
    writeFileSync(join(project, path), bytes)
  }
  execFileSync('git', ['init', '-q', '--template=', project], { timeout: 5000 })
  const original = current = await old.launch(dir)
  const { projectId, agentId } = await old.prepare(original, project)
  await original.request('/tasks', { goal: '核对导出说明', projectId })
  const legacy = await deliver(original, { requestId: 'legacy', agentId })
  const { id } = legacy
  assert.ok(legacy.revision)
  const legacyReport = await original.request(`/runs/${id}/report`)
  assert.equal(legacyReport.changes.tree, legacy.revision)
  assert.deepEqual(legacyReport.changes.files, ['export.txt'])
  await original.request('/tasks/1/accept', { runId: id, revision: legacy.revision })
  const [accepted] = (await task(original)).acceptances
  assert.equal(accepted.runId, id)
  await original.close()
  current = undefined
  t.diagnostic('b194b94 建库、交付及验收完成')

  // A different project now occupies the registered path. Neither edition may collect from it.
  const originalPath = join(root, 'original-project')
  renameSync(project, originalPath)
  const replacement = join(project, first.paths['file-0'])
  mkdirSync(dirname(replacement), { recursive: true })
  writeFileSync(replacement, '同名新项目的文件')
  const lab = await writingLab(t, agentDir, first, second)
  const app = current = await serve(dir, agentDir, true)
  assert.deepEqual((await task(app)).acceptances, [accepted])
  const history = (await task(app)).runs.find(run => run.id === id)?.submission
  assert.equal(history?.kind, 'historical')
  assert.deepEqual(history.verification, [])
  assert.equal(history.versions.tree, legacy.revision)
  await app.request('/tasks/1/after-accept', { action: 'reopen', acceptanceId: accepted.id, requestId: 'reopen' })
  const initial = await deliver(app, { requestId: 'first', agentId })
  assert.equal(initial.output, '初稿执行说明')
  assert.equal(initial.submission?.versions.document?.digest, first.digest)
  const anchor = { runId: initial.id, sectionId: 'body', blockId: 'line' }
  const question = '重新排列原件'
  const revised = await deliver(app, { requestId: 'second', agentId, sourceRunId: initial.id, question,
    review: { projectId, revision: initial.revision, ownerChangeId: null, anchor } })
  assert.equal(revised.submission?.versions.document?.digest, second.digest)
  for (const run of [initial, revised]) {
    assert.equal(run.inputTree, legacy.revision)
    assert.equal(run.cwd, null)
    assert.equal(run.resourceId, null)
    assert.equal(run.access, 'inspect')
  }
  const refs = execFileSync('git', ['--git-dir=.', 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/snapshots'], {
    cwd: join(dir, 'development', initial.id), encoding: 'utf8', timeout: 5000,
  })
  assert.equal(refs.trim(), `refs/snapshots/base ${legacy.revision}`)
  assert.equal(revised.output, '修订执行说明')
  assert.deepEqual(revised.feedback?.anchor, anchor)
  assert.equal(revised.feedback.response?.kind, 'report')
  await app.request('/tasks/1/accept', { runId: revised.id, revision: revised.revision })
  const { acceptances } = await task(app)
  assert.equal(acceptances.length, 2)
  assert.deepEqual(acceptances.find(row => row.id === accepted.id), accepted)
  assert.ok(acceptances.some(row => row.runId === revised.id && row.cycle === accepted.cycle + 1))

  async function checkReports(server: App) {
    const saved = await task(server)
    assert.deepEqual(saved.acceptances, acceptances)
    assert.equal(saved.acceptedRunId, revised.id)
    const reply = saved.runs.find(r => r.id === revised.id)!
    assert.equal(reply.sourceRunId, initial.id)
    assert.equal(reply.question, question)
    assert.deepEqual(reply.feedback, revised.feedback)
    await Promise.all([legacy, initial, revised].map(async run => {
      const report = await server.request(`/runs/${run.id}/report`)
      assert.equal(sha(report.output), sha(run.output))
      if (run.id === id) assert.equal(sha(JSON.stringify(report.changes)), sha(JSON.stringify(legacyReport.changes)))
    }))
  }
  async function checkAll(server: App) {
    const oldIndex = await server.request(`/runs/${id}/artifact`)
    assert.equal(oldIndex.kind, 'legacy')
    assert.equal(oldIndex.digest, sha(legacy.output))
    const section = await server.request(`/runs/${id}/artifact/sections/${oldIndex.sections[0].id}`)
    assert.equal(sha(section.blocks[0].text), sha(legacy.output))
    await Promise.all([checkReports(server), readEdition(server, initial.id, first), readEdition(server, revised.id, second)])
  }
  await checkAll(app)
  await app.close()
  current = undefined
  t.diagnostic('升级后两版封存、正式意见、再次验收和并发读取完成')

  await lab[Symbol.asyncDispose]()
  for (const path of [originalPath, project, join(dir, 'sessions')]) rmSync(path, { recursive: true })
  const restarted = current = await serve(dir, agentDir, true)
  await checkAll(restarted)
  await restarted.close()
  current = undefined
  t.diagnostic('无项目、无会话重启后并发读取完成')

  mkdirSync(copy)
  for (const name of ['board.sqlite', 'board.sqlite-wal', 'development', 'artifacts']) {
    if (name.endsWith('-wal') && !existsSync(join(dir, name))) continue
    cpSync(join(dir, name), join(copy, name), { recursive: true })
  }
  renameSync(dir, join(root, 'offline'))
  const restoredAgentDir = join(copy, 'pi-config')
  mkdirSync(restoredAgentDir)
  assertRejectsResourceSchema(join(root, 'previous'), copy)
  const rollback = current = await serve(copy, restoredAgentDir, true)
  await checkReports(rollback)
  await rollback.close()
  current = undefined
  t.diagnostic('b194b94 拒绝副本，现版回读三份说明、正式意见与两周期验收完成')

  // Simulate an incomplete restore. The same asset ID on the other run names a different object.
  const missing = first.draft.assets[0]
  const object = join(copy, 'artifacts', '1', missing.digest)
  const deferred = join(root, 'deferred')
  renameSync(object, deferred)
  const restored = current = await serve(copy, restoredAgentDir, true)
  const download = (runId: string) => fetch(`${restored.url}/api/runs/${runId}/artifact/assets/${missing.id}`)
  const gap = await download(initial.id)
  assert.equal(gap.status, 409)
  await gap.arrayBuffer()
  const other = await download(revised.id)
  assert.equal(other.status, 200)
  assert.equal(sha(Buffer.from(await other.arrayBuffer())), second.draft.assets[0].digest)
  await checkReports(restored)
  renameSync(deferred, object)
  await checkAll(restored)
  const bytes = execFileSync('git', ['--git-dir=.', 'cat-file', 'blob', `${legacy.revision}:export.txt`], {
    cwd: join(copy, 'development', id), timeout: 5000,
  })
  assert.equal(sha(bytes), sha('全部记录'))
  t.diagnostic('副本再升级后清单、正文、原件、说明、意见、验收和旧代码历史一致')
})
