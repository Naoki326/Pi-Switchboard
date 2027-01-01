import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { parseSkillBlock } from '@earendil-works/pi-coding-agent'
import { registerMethods } from '../src/method-catalog.ts'
import type { Task } from '../src/model.ts'
import { calls, serve, temporaryRoot, waitRun } from './fixture.ts'
import { methodLab, toolResults } from './team-method-lab.ts'

function publish(dir: string, version: string) {
  const root = join(dir, 'source')
  mkdirSync(join(root, 'skills/stock'), { recursive: true })
  mkdirSync(join(root, 'skills/verify'), { recursive: true })
  const entry = 'skills/stock/SKILL.md'
  const worker = 'skills/stock/worker.md'
  const sibling = 'skills/verify/SKILL.md'
  writeFileSync(join(root, entry), `---\nname: stock\ndescription: 库存修改\ndisable-model-invocation: true\n---\n库存入口 ${version}`)
  writeFileSync(join(root, worker), `接手约定 ${version}，先读 fix.md`)
  writeFileSync(join(root, 'skills/stock/fix.md'), `修复手册 ${version}，再读 ../verify/SKILL.md`)
  writeFileSync(join(root, sibling), `---\nname: verify\ndescription: 核实库存\n---\n核对零库存 ${version}`)
  writeFileSync(join(root, 'check.sh'), `#!/bin/sh\n# ${version}\ngrep 'count > 0' stock.ts\n`, { mode: 0o755 })
  registerMethods(dir, [{ kind: 'directory', root, entry, source: 'examples/stock', version, requirements: {
    'skills/stock/fix.md': { worker, files: [sibling], executables: ['check.sh'], roles: { developer: 'lab/scout' } },
  } }])
}

const before = 'export const available = (count: number) => count >= 0'
const after = 'export const available = (count: number) => count > 0'

test('单工位原生分工：重启换版后先读原包，改指定输入，原分支一次收回署名和分歧', { timeout: 55000 }, async t => {
  const dir = temporaryRoot('team-method-handoff-')
  const project = dir + '-project'
  mkdirSync(project)
  writeFileSync(join(project, 'stock.ts'), before)
  const lab = await methodLab(dir)
  const crash = join(dir, 'crash-at')
  async function boot(condition?: string) {
    if (condition) writeFileSync(crash, JSON.stringify({ when: 'after', condition }))
    else rmSync(crash, { force: true })
    return serve(dir, lab.agentDir, true, false, undefined, new URL('./team-method-process.mjs', import.meta.url))
  }
  let app = await boot("SELECT 1 FROM continuations WHERE kind='branch' AND state='ready'").catch(async error => {
    await lab.close()
    throw error
  })
  t.after(async () => {
    try { await app.close().catch(error => assert.match(error.message, /SIGKILL/)) }
    finally {
      await lab.close()
      for (const item of readdirSync(dir, { recursive: true, withFileTypes: true })) {
        if (item.isDirectory()) chmodSync(join(item.parentPath, item.name), 0o700)
      }
      for (const path of [dir, project]) rmSync(path, { recursive: true, force: true })
    }
  })
  async function waitForCrash() {
    await t.waitFor(() => assert.rejects(app.request('/desk')), { timeout: 18000 })
    await assert.rejects(app.close(), /SIGKILL/)
  }

  publish(dir, 'alpha')
  const [{ name, revision }] = await app.request('/methods')
  const method = { name, revision }
  const { id: projectId } = await app.request('/projects', { path: project })
  for (const [name, model] of [['负责人', 'lead'], ['开发者', 'scout'], ['核对者', 'review']]) {
    await app.request('/agents', { name, role: '库存协作', provider: 'lab', model })
  }
  const investment = { account: 'inventory', reason: '核对库存', urgency: 'commitment' }
  await app.request('/tasks', { goal: '核对零库存规则并交回开发分工', criteria: '先不上线', projectId, investment })
  const team = await app.request('/tasks/1/team', { revision: 0, ownerAgentId: 1, participantIds: [] })
  const { id } = await app.request('/tasks/1/runs', { agentId: 1, transferId: team.teamChanges[0].id, requestId: 'start', method })
  await waitForCrash()
  assert.deepEqual(calls(dir).map(c => c.model), ['lead'])
  assert.deepEqual(toolResults(dir).map(c => c.name), ['dispatch_team'])

  publish(dir, 'beta')
  writeFileSync(join(project, 'stock.ts'), '安排后宿主版本')
  app = await boot("SELECT 1 WHERE (SELECT count(*) FROM runs WHERE parentRunId IS NOT NULL AND status='succeeded')=2")
  await waitForCrash()
  assert.deepEqual(calls(dir).map(c => c.model).sort(), ['lead', 'review', 'scout'])
  app = await boot()
  const [resuming]: Task[] = await app.request('/tasks')
  const next = await waitRun(app, resuming.runs[0].id, r => r.status === 'succeeded')
  assert.equal(next.resumedFrom, id)
  await app.close()
  app = await boot()

  const [current] = await app.request('/methods')
  assert.equal(current.name, name)
  assert.equal(current.version, 'beta')
  assert.notEqual(current.revision, revision)
  const [task]: Task[] = await app.request('/tasks')
  assert.deepEqual(task.runs.map(r => r.id), [next.id, id])
  const [returned, origin] = task.runs
  assert.ok(origin.inputTree && origin.sessionId)
  assert.equal(returned.sessionId, origin.sessionId)
  assert.equal(returned.sessionFrom, origin.id)
  assert.equal(task.reviews.length, 2)
  assert.equal(new Set([origin, ...task.reviews].map(r => r.sessionId)).size, 3)
  for (const run of [...task.runs, ...task.reviews]) {
    assert.deepEqual(run.investment, investment)
    assert.deepEqual(run.method, { ...method, invoke: run.id === id })
  }

  const wire = calls(dir)
  const tools = toolResults(dir)
  assert.equal(wire.length, 4)
  assert.equal(wire.at(-1)!.model, 'lead')
  assert.match(parseSkillBlock(wire[0].input)!.content, /库存入口 alpha/)
  const keepers = readFileSync(join(dir, 'keepers.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(keepers.length, wire.length * 2)
  assert.equal(new Set(keepers.map(e => e.pid)).size, 4)
  for (const [index, turn] of wire.entries()) {
    const { pid, ready } = keepers[index * 2]
    assert.ok(Number.isSafeInteger(pid) && ready)
    assert.deepEqual(keepers[index * 2 + 1], { pid, exit: 0 })
    if (turn.model === 'lead') continue
    const worker = /^Read (\/.+\/skills\/stock\/worker\.md) before anything else\.$/.exec(turn.input.split('\n')[0])?.[1]
    assert.ok(worker, turn.input)
    assert.equal(worker, ready)
    assert.match(turn.input, /先不上线/)
    assert.doesNotMatch(turn.input, /<skill name=|库存入口 beta/)
    assert.ok(turn.input.includes('接续版本：' + origin.inputTree))
    const [first, manual, sibling, source] = tools.filter(c => c.model === turn.model)
    assert.deepEqual(first, { model: turn.model, name: 'read', path: worker, result: '接手约定 alpha，先读 fix.md' })
    assert.equal(manual.result, '修复手册 alpha，再读 ../verify/SKILL.md')
    assert.match(sibling.result, /核对零库存 alpha$/)
    assert.equal(source.result, before)
    t.diagnostic(JSON.stringify({ pid, firstLine: turn.input.split('\n')[0], first }))
  }

  const developer = task.reviews.find(r => r.executor === '开发者')!
  assert.ok(developer.revision && developer.revision !== origin.inputTree)
  assert.equal(returned.inputTree, developer.revision)
  assert.equal(returned.output, after)
  assert.equal(readFileSync(join(project, 'stock.ts'), 'utf8'), '安排后宿主版本')
  const changes = tools.filter(c => c.model === 'scout').slice(4)
  assert.deepEqual(changes.map(c => [c.name, c.path]), [['edit', 'stock.ts'], ['read', 'stock.ts']])
  assert.equal(changes[1].result, after)
  assert.deepEqual(tools.filter(c => c.model === 'lead').map(c => c.name), ['dispatch_team', 'read'])
  assert.deepEqual(tools.at(-1), { model: 'lead', name: 'read', path: 'stock.ts', result: after })

  const received = wire.at(-1)!.input
  assert.doesNotMatch(received, /before anything else|<skill name=/)
  assert.ok(received.includes('接续版本：' + developer.revision))
  assert.match(received, /开发者.*现货排除零库存/s)
  assert.match(received, /核对者.*分歧：预订仍需显示零库存/s)
  const batches = [...received.matchAll(/^本轮回报：(.+)$/gm)]
  assert.equal(batches.length, 1)
  const reports = JSON.parse(batches[0][1])
  assert.equal(reports.length, 2)
  for (const child of task.reviews) {
    assert.equal(child.parentRunId, id)
    assert.equal(child.inputTree, origin.inputTree)
    const report = reports.find((r: { id: string }) => r.id === child.id)
    assert.equal(report.executor, child.executor)
    assert.equal(report.inputTree, child.inputTree)
    assert.equal(report.revision, child.revision)
    const notes = task.board.filter(e => e.runId === child.id && e.author === child.executor)
    assert.equal(notes.length, 1)
    assert.ok(notes[0].text.includes(child.output))
    assert.ok(received.includes(JSON.stringify(notes[0].text)))
  }
  t.diagnostic(JSON.stringify({ keepers, method, current: current.revision, investment: returned.investment,
    parent: id, session: returned.sessionId, reports, notes: task.board.map(e => [e.author, e.text]), changes, output: returned.output }))
})
