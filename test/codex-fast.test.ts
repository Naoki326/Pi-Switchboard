import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout } from 'node:timers/promises'
import type { Mail } from '../src/mail.ts'
import type { Task } from '../src/model.ts'
import { calls, serve, temporaryRoot, waitRun } from './fixture.ts'
import { simulator } from './provider.ts'

const entry = join('npm', 'node_modules', '@calesennett', 'pi-codex-fast', 'extensions', 'codex-fast.ts')
const plugin = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent'), entry)
const agent = { name: '林深', role: '分析', provider: 'openai', model: 'gpt-5.4' }

test('没有 Fast 插件时不提供开关，也不因设置而投递', async t => {
  const dir = temporaryRoot('fast-off-')
  const app = await serve(dir, join(dir, 'pi'), true)
  t.after(app.close)
  assert.equal((await app.request('/desk')).codexFastProviders, undefined)
  const { id: agentId } = await app.request('/agents', agent)
  await assert.rejects(app.request('/mail', { requestId: 'bad', agentId, question: '你好', codexFast: true }))
  assert.deepEqual(await app.request('/mail'), [])
})

test('Fast 入口损坏时，关闭状态仍可正常回复并看到诊断', async t => {
  const dir = temporaryRoot('fast-invalid-')
  const lab = await simulator(dir)
  t.after(lab.close)
  const target = join(lab.agentDir, entry)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, "throw Error('插件损坏')")
  const models = join(lab.agentDir, 'models.json')
  const { providers } = JSON.parse(readFileSync(models, 'utf8'))
  providers.openai = { ...providers.lab, models: [{ id: agent.model }] }
  providers.lab.models.push(...providers.openai.models)
  writeFileSync(models, JSON.stringify({ providers }))

  const launched = join(dir, 'fast-launched')
  // Extension paths travel in the keeper's IPC selection, not in argv.
  const observe = `import child from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    import { writeFileSync } from 'node:fs'
    const fork = child.fork
    child.fork = (url, ...args) => {
      const keeper = fork(url, ...args)
      if (url instanceof URL && url.pathname.endsWith('/extension-keeper.ts')) {
        const send = keeper.send.bind(keeper)
        keeper.send = (message, ...rest) => {
          if (Array.isArray(message) && message.some(item => item.entry?.source === ${JSON.stringify(target)})) {
            writeFileSync(${JSON.stringify(launched)}, 'started')
          }
          return send(message, ...rest)
        }
      }
      return keeper
    }
    syncBuiltinESMExports()`
  const app = await serve(dir, lab.agentDir, true, false, undefined, new URL('data:text/javascript,' + encodeURIComponent(observe)))
  t.after(app.close)
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const attempts = db.prepare('SELECT kind,owner,source,state,status FROM outbound_attempts')
  const wire = () => readFileSync(join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))

  const { id: agentId } = await app.request('/agents', agent)
  const { id } = await app.request('/tasks', { goal: '普通回复', agentId })
  const desk = await app.request('/desk')
  assert.ok(desk.codexFastProviders.includes(agent.provider))
  assert.equal(desk.tasks[0].codexFast, false)
  const run = await app.request(`/tasks/${id}/runs`, { agentId, requestId: 'no-fast' })
  const blocked = await waitRun(app, run.id, r => r.status === 'failed')
  assert.deepEqual([blocked.provider, blocked.model], ['openai', 'gpt-5.4'])
  assert.match(blocked.error!, /仅开放本地回环验证/)
  assert.equal(blocked.promptDeliveryState, 'unsent')
  assert.equal(blocked.sessionId, null)
  assert.equal(blocked.output, '')
  assert.deepEqual(attempts.all(), [])
  assert.deepEqual(wire(), [])

  const profile = `/agents/${agentId}/profile`
  const local = { id: 'local', name: '回环', description: '', model: { provider: 'lab', model: agent.model }, options: {} }
  await app.request(profile, { ...await app.request(profile), presets: [local] })
  const selected = await app.request(`/tasks/${id}/runs`, { agentId, requestId: 'local', presetId: local.id })
  const reply = await waitRun(app, selected.id, r => r.status === 'succeeded')
  assert.deepEqual([reply.provider, reply.model], ['lab', 'gpt-5.4'])
  assert.equal(reply.promptDeliveryState, 'received')
  assert.match(reply.output, /普通回复/)

  assert.equal((await app.request('/desk')).extensionHost, true)
  assert.equal(existsSync(launched), false)
  await assert.rejects(app.request(`/tasks/${id}/extensions`, { interactive: true, editorText: '' }), /Codex Fast 加载失败：扩展初始化出错/)
  assert.ok(existsSync(launched))
  assert.equal((await app.request('/desk')).tasks[0].codexFast, false)

  assert.equal(calls(dir).length, 1)
  const requests = wire()
  assert.deepEqual(requests.map(r => [r.model, r.service_tier]), [['gpt-5.4', undefined], ['gpt-5.4', undefined]])
  const submission = requests[1].messages.at(-2).tool_calls[0].function
  assert.equal(submission.name, 'submit_delivery')
  assert.equal(JSON.parse(submission.arguments).report, reply.output)
  const attempt = ['run', reply.id, new URL(providers.openai.baseUrl).origin, 'finished', 200]
  assert.deepEqual(attempts.all().map(a => [a.kind, a.owner, a.source, a.state, a.status]), [attempt, attempt])
})

test('Fast 隔离私聊话题与整项工作，执行中切换从下次请求生效', { skip: !existsSync(plugin) }, async t => {
  const dir = temporaryRoot('codex-fast-')
  let during: (() => Promise<unknown>) | undefined
  const lab = await simulator(dir, false, async () => {
    const change = during
    during = undefined
    await change?.()
  })
  t.after(lab.close)
  const target = join(lab.agentDir, entry)
  mkdirSync(dirname(target), { recursive: true })
  copyFileSync(plugin, target)
  const models = join(lab.agentDir, 'models.json')
  const { providers } = JSON.parse(readFileSync(models, 'utf8'))
  providers.openai = { ...providers.lab, models: [{ id: agent.model }] }
  writeFileSync(models, JSON.stringify({ providers }))
  const app = await serve(dir, lab.agentDir, true)
  t.after(app.close)
  const { request } = app
  const { id: agentId } = await request('/agents', agent)
  const log = () => readFileSync(join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const tiers = () => log().map(row => row.service_tier)
  const letters = (): Promise<Mail[]> => request('/mail')
  async function finished(id: number) {
    const deadline = Date.now() + 20000
    while (true) {
      const mail = (await letters()).find(m => m.id === id)!
      if (mail.status === 'succeeded') return mail
      assert.ok(mail.status === 'running' && Date.now() < deadline, mail.error ?? mail.status)
      await setTimeout(60)
    }
  }
  async function ask(question: string, settings = {}) {
    const mail = await request('/mail', { requestId: question, agentId, question, ...settings })
    await request(`/mail/${mail.id}/wake`, {})
    return finished(mail.id)
  }
  const first = await ask('第一题', { codexFast: true })
  const other = await ask('另一题')
  const follow = await ask('追问', { replyTo: first.id })
  assert.equal(first.sessionId, follow.sessionId)
  assert.equal(other.codexFast, false)
  await assert.rejects(request(`/mail/${follow.id}/codex-fast`, { codexFast: false }))
  const result = await request(`/mail/${first.id}/extensions`, { command: '/codex-fast' })
  assert.equal(result.codexFast, false)
  assert.equal(log().length, 3)
  assert.deepEqual(await letters(), [follow, other, { ...first, codexFast: false }])
  await ask('继续', { replyTo: follow.id })
  assert.deepEqual(tiers(), ['priority', undefined, 'priority', undefined])
  for (const call of calls(dir)) assert.doesNotMatch(call.input, /\/codex-fast/)

  const root = await request('/tasks', { goal: '比较部署方式', codexFast: true })
  const child = await request(`/tasks/${root.id}/children`, { goal: '核对依赖' })
  const separate = await request('/tasks', { goal: '其他工作' })
  const toggle = (id: number, codexFast: boolean) => request(`/tasks/${id}/codex-fast`, { codexFast })
  const tasks: Task[] = (await request('/desk')).tasks
  assert.deepEqual(tasks.map(task => [task.id, task.codexFast]), [[separate.id, false], [child.id, true], [root.id, true]])
  assert.equal(log().length, 4)
  const run = await request(`/tasks/${child.id}/runs`, { agentId, requestId: 'child', collaborate: false })
  await waitRun(app, run.id, r => r.status === 'succeeded')
  const inquiry = await request(`/tasks/${child.id}/inquiry`, { runId: run.id, requestId: 'why', question: '说明依据' })
  await finished(inquiry.id)
  await ask('私聊仍关闭', { replyTo: first.id })
  assert.deepEqual(tiers().slice(4), ['priority', 'priority', 'priority', undefined])
  assert.equal(log()[5].messages.at(-2).tool_calls[0].function.name, 'submit_delivery')
  assert.equal(calls(dir).length, 7)
  const command = await request(`/tasks/${child.id}/extensions`, { command: '/codex-fast' })
  assert.equal(command.codexFast, false)
  assert.equal((await request('/desk')).tasks.find((t: Task) => t.id === root.id).codexFast, false)
  assert.equal(log().length, 8)
  await request(`/tasks/${root.id}/team`, { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const transferId = (await request('/desk')).tasks.find((task: Task) => task.id === root.id).teamChanges.at(-1).id
  during = () => {
    during = () => toggle(root.id, false)
    return toggle(child.id, true)
  }
  const work = await request(`/tasks/${root.id}/runs`, { agentId, requestId: 'owner', transferId, consultantIds: [] })
  await waitRun(app, work.id, r => r.status === 'succeeded')
  assert.deepEqual(tiers().slice(8), [undefined, 'priority', undefined])

  await toggle(root.id, true)
  const lead = await request('/agents', { ...agent, name: '青禾', provider: 'lab', model: 'lead' })
  const consult = await request(`/tasks/${child.id}/runs`, { agentId: lead.id, requestId: 'consult', consultantIds: [agentId] })
  await waitRun(app, consult.id, r => r.status === 'succeeded')
  assert.ok((await letters()).some(m => m.runId === consult.id && m.agentId === agentId && m.answer))
  assert.deepEqual(tiers().slice(11), [undefined, 'priority', undefined, undefined, undefined])
})
