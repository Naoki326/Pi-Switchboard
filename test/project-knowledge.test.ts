import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import type { Activity, CodeStart } from '../src/model.ts'
import { calls, launch, prepare, waitRun } from './fixture.ts'

const goal = '出具候选变更后的验收报告'
const context = '用户选定：一号；随后新增：二号。'
const decision = '验收绑定用户选定的交付'
const adr = 'docs/adr/0004-accept.md'

async function documents(project: string, column?: string) {
  await mkdir(join(project, 'docs/adr'), { recursive: true })
  await writeFile(join(project, 'GLOSSARY.md'), '验收对象：具体交付。')
  if (column) await writeFile(join(project, 'docs/domain.md'), `验收报告列名：${column}`)
  await writeFile(join(project, adr), `---\nstatus: accepted\n---\n# ${decision}\n避免新候选改变人工判断的对象。`)
}

async function report(app: Awaited<ReturnType<typeof launch>>, projectId: number, name: string, startFrom?: CodeStart, extra = '') {
  const agent = await app.request('/agents', { name, role: '复核', provider: 'lab', model: 'scout' })
  const task = await app.request('/tasks', { projectId, goal, context: context + extra, startFrom })
  await app.request(`/tasks/${task.id}/team`, { revision: 0, ownerAgentId: agent.id, participantIds: [] })
  const job = await app.request(`/tasks/${task.id}/runs`, { agentId: agent.id, requestId: crypto.randomUUID() })
  await waitRun(app, job.id, r => r.status === 'succeeded', 60000)
  const { events, output }: { events: Activity[]; output: string } = await app.request(`/runs/${job.id}/report`)
  const reads = events.filter(e => e.tool === 'read' && !e.failed)
  return { output, reads, input: calls(app.dir).at(-1)! }
}

test('交代不含规则和列名：新成员按各自项目副本的词表、领域规则、ADR 出具不同报告', async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId } = await prepare(app)
  for (const name of ['青禾', '小林']) {
    const column = '凭据-' + crypto.randomUUID()
    await documents(app.project, column)
    const { reads, output, input } = await report(app, projectId, name)
    assert.ok(reads.some(e => e.path === 'docs/domain.md' && e.result === `验收报告列名：${column}`))
    assert.ok(reads.some(e => e.path === adr && e.result.includes(decision)))
    assert.ok(reads.some(e => e.path === 'GLOSSARY.md' && e.result.includes('具体交付')))
    assert.ok(input.input.includes(column))
    assert.ok(output.includes(`| ${column} |\n| --- |\n| 一号 |`), output)
    for (const source of ['GLOSSARY.md', 'docs/domain.md', adr, decision]) assert.ok(output.includes(source), output)
  }
})

test('沿领域指引查读项目自定的报告规则：列名只出现在后续 read 结果，未读材料不算采用', async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId } = await prepare(app)
  const guide = join(app.project, 'docs/agents')
  await mkdir(guide, { recursive: true })
  await writeFile(join(guide, 'domain.md'), '验收时查 [报告规则](../acceptance.md)。')
  await documents(app.project)
  await writeFile(join(app.project, 'docs/unrelated.md'), '不相关的项目材料')
  for (const name of ['北组', '南组']) {
    const column = crypto.randomUUID()
    const path = 'docs/acceptance.md'
    await writeFile(join(app.project, path), `验收报告列名：${column}`)
    const { input, reads, output } = await report(app, projectId, name)
    assert.ok(input.input.includes('../acceptance.md'))
    assert.ok(!input.input.includes(column))
    assert.ok(reads.some(e => e.path === path && !e.detail.includes('自动') && e.result.includes(column)))
    assert.ok(output.includes(`| ${column} |`), output)
    assert.ok(output.includes(path))
    assert.doesNotMatch(JSON.stringify({ input, reads, output }), /不相关的项目材料/)
  }
})

test('甲的交付只共享指定树：跨团队复用，旧快照说明缺口，不切宿主或带入其他项目', async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId, agentId } = await prepare(app)
  const { id: taskId } = await app.request('/tasks', { projectId, goal: '历史交付回环', context: '专属标记甲' })
  const path = `/tasks/${taskId}`
  async function deliver() {
    const { id } = await app.request(path + '/runs', { agentId, requestId: crypto.randomUUID() })
    const run = await waitRun(app, id, r => r.status === 'succeeded', 60000)
    assert.ok(run.revision)
    return { taskId, runId: id, tree: run.revision }
  }
  const old = await deliver()
  await app.request(path + '/board', { kind: 'decision', requestId: 'a', text: decision + '（甲板原话）' })
  await app.request(path + '/team', { revision: 0, ownerAgentId: agentId, participantIds: [agentId], note: '临时分工北辰' })
  await app.request('/mail', { agentId, requestId: 'private', question: '甲的私聊内容' })
  const column = crypto.randomUUID()
  await documents(app.project, column)
  const revised = await deliver()
  assert.notEqual(old.tree, revised.tree)
  await documents(app.project, '宿主另改列')
  for (const name of ['甲外一组', '甲外二组']) {
    const { reads, output, input } = await report(app, projectId, name, revised)
    assert.ok(input.input.includes(`负责人：${name}`))
    assert.ok(reads.some(e => e.detail.includes(revised.tree) && e.result.includes(column)))
    assert.ok(output.includes(`| ${column} |\n| --- |\n| 一号 |`), output)
    assert.match(output, /docs\/adr\/0004-accept\.md/)
    assert.doesNotMatch(JSON.stringify({ input, reads, output }), /专属标记甲|甲板原话|临时分工北辰|甲的私聊内容|宿主另改列/)
  }
  const earlier = await report(app, projectId, '旧版组', old, `已知后续修订：${adr}。`)
  assert.ok(earlier.input.input.includes(old.tree))
  assert.deepEqual(earlier.reads, [])
  assert.match(earlier.output, /0004-accept.*本版缺少.*无法确定验收对象/)
  const other = await app.request('/projects', { path: app.second })
  const separate = await report(app, other.id, '库存组')
  for (const result of [earlier, separate]) {
    assert.doesNotMatch(JSON.stringify(result), /甲板原话|临时分工北辰|宿主另改列|验收绑定用户选定的交付/)
    assert.ok(!JSON.stringify(result).includes(column))
  }
  assert.equal(separate.output, '当前版本依据不足')
})

test('超出一次读取范围的文档保留查读路径，不把残缺规则当成已读全文', async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId } = await prepare(app)
  await documents(app.project, '验收标识')
  await writeFile(join(app.project, 'docs/rules.md'), '历史示例'.repeat(6000) + '正文末尾')
  const { input, reads, output } = await report(app, projectId, '报告组')
  assert.ok(input.input.includes('docs/rules.md'))
  assert.ok(!input.input.includes('历史示例'))
  assert.ok(!reads.some(e => e.path === 'docs/rules.md'))
  assert.match(output, /\| 验收标识 \|/)
})

test('相反的有效规则影响验收对象；提议不解决冲突，明确替代后只用现行决定', async t => {
  const app = await launch()
  t.after(app.close)
  const { projectId } = await prepare(app)
  await documents(app.project, '交付编号')
  const old = 'docs/adr/0001-latest.md'
  await writeFile(join(app.project, old), '---\nstatus: accepted\n---\n# 验收绑定最新交付')
  await writeFile(join(app.project, 'docs/adr/0002-draft.md'), '---\nstatus: proposed\nsupersedes: ADR-0001\n---\n# 验收绑定草案目标')
  await writeFile(join(app.project, 'docs/adr/0003-past.md'), '---\nstatus: superseded\n---\n# 验收绑定弃用目标')
  const conflict = await report(app, projectId, '复核一组')
  assert.match(conflict.output, /冲突.*一号.*二号/)
  for (const path of [old, adr]) assert.ok(conflict.output.includes(path))
  assert.doesNotMatch(conflict.input.input, /草案目标|弃用目标/)
  await writeFile(join(app.project, adr), `---\nstatus: accepted\nsupersedes: ADR-0001\n---\n# ${decision}`)
  const current = await report(app, projectId, '复核二组')
  assert.doesNotMatch(current.input.input, /验收绑定最新交付|草案目标|弃用目标/)
  assert.match(current.output, /\| 一号 \|/)
  assert.doesNotMatch(current.output, /冲突|二号/)
})
