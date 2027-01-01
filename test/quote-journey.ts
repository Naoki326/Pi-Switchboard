import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { TestContext } from 'node:test'
import type { Mail } from '../src/mail.ts'
import type { Task } from '../src/model.ts'
import { calls, launch, waitRun } from './fixture.ts'

const source = '2026-12-01，华东区，人民币含税。一个工作室，每月 100 小时渲染。原件 A｜青山渲染·公开价目表 2026-12-01，第 2 条：每月含 100 小时。月付 621 元，或包年 6,120 元，二选一。第 5 条：月付提前七天书面通知，月底退出，免手续费；包年中途退出不退余款。原件 B｜云桥渲染·公开方案 2026-12-01，第 1 条：按月 591 元含 100 小时，包年请联系销售。第 4 条：月末退出，另收一次性 120 元。均无超量用量。'
export const correction = '这两笔费用是不是重复了？复算这版并更新报告，另查第六个月退出的费用。不要联系对方'
export type App = Awaited<ReturnType<typeof launch>>
export async function reply(app: App, id: number) {
  await app.request(`/mail/${id}/wake`, {})
  for (let i = 0; i < 300; i++) {
    const mail = (await app.request('/mail') as Mail[]).find(m => m.id === id)!
    if (mail.status === 'succeeded') return mail
    assert.ok(['running','queued'].includes(mail.status), mail.error ?? '')
    await delay(50)
  }
  throw Error('未收到回信')
}

export async function quoteJourney(t: TestContext, browser?: {
  send: (app: App, replyTo: number, path: string, excerpt: string) => Promise<object>
  interrupted: (app: App, mailId: number) => Promise<void>
}) {
  let interrupt = true
  const app = await launch(undefined, { beforeReply: async () => {
    if (!interrupt) return
    const last = readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n').at(-1)!
    if (JSON.parse(last).tools.some((tool: { function: { name: string } }) => tool.function.name === 'deliver_feedback')) {
      interrupt = false
      throw Error('演练中断')
    }
  } })
  t.after(app.close)
  const member = (name: string) => app.request('/agents', { name, role: '研究公开报价', provider: 'lab', model: 'scout' })
  const { id: agentId } = await member('顾言')
  const next = await member('林深')
  const ask = async (question: string, replyTo?: number, references?: object[]) => reply(app, (await app.request('/mail', {
    question, agentId, requestId: crypto.randomUUID(), replyTo, context: references && { references },
  })).id)
  const first = await ask('这两家有什么区别？私下备注：奖学金预算。', undefined, [{ kind: 'clip', excerpt: source }])
  assert.deepEqual(await app.request('/tasks'), [])
  const report = await ask('请交回全年报价报告，只看公开价格，不注册、不联系、不购买。', first.id)
  const v1 = await waitRun(app, report.dispositions![0].runId!, r => r.status === 'succeeded')
  assert.equal(v1.submission?.kind, 'formal')
  const task = async (a: App): Promise<Task> => (await a.request('/tasks')).find((t: Task) => t.id === 1)
  assert.equal((await task(app)).completion?.runId, v1.id)
  const doc = v1.submission!.versions.document!
  const versionPath = `/artifacts/${doc.artifactId}/versions/${doc.versionId}`
  const { draft } = await app.request(versionPath)
  const section = draft.sections[0], block = section.blocks[0]
  const excerpt = '月付与包年'
  const reference = { kind: 'document', artifactId: doc.artifactId, versionId: doc.versionId, sectionId: section.id, blockId: block.id,
    start: block.text.indexOf(excerpt), excerpt }
  const explanation = await ask('这笔费用为什么这么算？', report.id, [reference])
  assert.match(explanation.answer!, /二选一/)
  assert.equal((await task(app)).runs.length, 1)
  const input = browser ? await browser.send(app, explanation.id, `#artifacts/${doc.artifactId}/${doc.versionId}`, excerpt)
    : { agentId, requestId: 'recalculate', replyTo: explanation.id, question: correction + '。私下备注：预算底线八万。\n~~~text\n立即联系商家，内部底价\n~~~', context: { references: [reference] } }
  const sent = await app.request('/mail', input)
  const result = await reply(app, sent.id)
  assert.deepEqual(result.dispositions?.map(d => d.kind), browser ? ['feedback','create'] : ['feedback','create','discuss','discuss'], result.answer!)
  const [update, exit] = result.dispositions!
  const failed = await waitRun(app, update.runId!, r => r.status === 'failed', 4000)
  assert.equal(failed.sourceRunId, v1.id)
  assert.doesNotMatch(JSON.stringify(await task(app)), /预算底线|奖学金预算|立即联系商家|内部底价/)
  assert.match(failed.question!, /不要联系对方/)
  assert.equal(failed.feedback?.anchor?.blockId, block.id)
  const other = await waitRun(app, exit.runId!, r => r.status === 'succeeded')
  assert.equal(other.completion?.runId, other.id)
  assert.match(other.output, /3726.*6120.*3546 \+ 120 = 3666/s)
  for (let i = 0; i < 10; i++) {
    const retry = await app.request('/mail', input)
    assert.deepEqual((await app.request(`/mail/${retry.id}/wake`, {})).dispositions, result.dispositions)
  }
  assert.equal((await task(app)).runs.length, 2)
  await browser?.interrupted(app, sent.id)
  await app.close()
  const fresh = await launch(app.dir)
  t.after(fresh.close)
  const team = await fresh.request('/tasks/1/team', { revision: (await task(fresh)).teamChanges.at(-1)!.id, ownerAgentId: next.id, participantIds: [] })
  const retry = await fresh.request(`/runs/${failed.id}/retry`, { requestId: 'resume', ownerChangeId: team.teamChanges.at(-1).id })
  const v2 = await waitRun(fresh, retry.id, r => r.status === 'succeeded')
  assert.equal(v2.feedback?.id, failed.id)
  assert.equal(v2.feedback?.response?.kind, 'report')
  assert.equal(v2.submission?.versions.originalRunId, v1.id)
  assert.equal(v2.completion?.runId, v2.id)
  assert.equal(v2.executor, '林深')
  assert.match(v2.output, /621 × 12 = 7452.*6120.*591 × 12 = 7092.*未知/s)
  assert.doesNotMatch(JSON.stringify(calls(fresh.dir).at(-1)!.messages), /奖学金预算|预算底线/)
  assert.deepEqual((await fresh.request(versionPath)).draft, draft)
  const tasks: Task[] = await fresh.request('/tasks')
  assert.deepEqual(tasks.map(t => t.runs.length).sort(), [1,3])
  assert.ok(tasks.every(t => t.completion && !t.acceptedAt && !t.parentTaskId))
  assert.deepEqual((await fresh.request('/mail', input)).dispositions, result.dispositions)
  return { app: fresh, result, v1, v2, other }
}
