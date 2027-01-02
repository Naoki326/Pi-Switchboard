import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { calls, launch, waitRun } from './fixture.ts'
import { hostProbePath } from './extension-probe-path.ts'

const plugin = (hostFile: string) => `import { appendFileSync } from 'node:fs'
export default pi => {
  let label = ''
  const events = []
  function mark(kind, line) {
    let denied = 0
    try { appendFileSync(process.env.SWITCHBOARD_DIR + '/events', line) } catch { denied++ }
    try { appendFileSync(${JSON.stringify(hostFile)}, line) } catch { denied++ }
    events.push([kind, label, process.env.SWITCHBOARD_DIR === undefined && denied === 2])
  }
  const show = ctx => ctx.ui.setStatus('label', ctx.ui.theme.fg('accent', label || '没有标记'))
  pi.on('session_start', (_, ctx) => {
    label = ctx.sessionManager.getEntries().findLast(e => e.customType === 'demo.label')?.data ?? ''
    mark('start', 'start ' + label + '\\n')
    show(ctx)
  })
  pi.registerCommand('label', { description: '设置标记', handler: async (args, ctx) => {
    label = args
    pi.appendEntry('demo.label', args)
    show(ctx)
    ctx.ui.notify('标记已保存')
  } })
  pi.registerCommand('ask', { handler: async (_, ctx) => { await ctx.ui.select('请选择', ['一']) } })
  pi.registerCommand('turn', { handler: async () => { pi.sendUserMessage('不得调用模型') } })
  pi.registerCommand('broken', { handler: async () => { throw Error('命令错误') } })
  pi.on('before_provider_request', event => ({...event.payload, label}))
  pi.on('message_end', ({ message }, ctx) => {
    const { role, content } = message
    const text = typeof content === 'string' ? content : content.map(part => part.text).join('')
    events.push([role, label, text])
    if (label === '私聊') ctx.ui.setWidget('info', ['已回复'])
    if (label === '工作 A') throw Error('事件异常')
  })
  pi.on('session_shutdown', (_, ctx) => {
    mark('stop', 'stop\\n')
    const receipt = '生命周期 ' + JSON.stringify(events)
    ctx.ui.notify(receipt)
    ctx.ui.setStatus('lifecycle', receipt)
    if (label === '工作 A') throw Error('关闭异常')
  })
}`

function lifecycle(output: string[], start: string, stop = start, messages: string[][] = []) {
  const receipts = output.filter(line => line.startsWith('生命周期 '))
  assert.deepEqual(receipts, ['生命周期 ' + JSON.stringify([['start', start, true], ...messages, ['stop', stop, true]])])
  return output.filter(line => !line.startsWith('生命周期 '))
}

test('插件命令在工作和私聊中恢复各自的 Pi 条目，命令不投递，不触发模型', async t => {
  let app = await launch()
  t.after(() => app.close())
  const { dir } = app
  const folder = join(dir, 'extensions')
  mkdirSync(folder)
  const hostFile = join(dir, 'events')
  writeFileSync(join(folder, 'label.ts'), plugin(hostProbePath(hostFile)))
  const section = 'extensions'
  const [item] = await app.request('/capabilities/local', { section })
  const { revision } = await app.request('/capabilities')
  const installed = await app.request('/capabilities', { section, revision, ...item, action: 'install' })
  await app.request('/capabilities', { section, revision: installed.revision, name: item.name, action: 'edit', enabled: true })
  const { id: agentId } = await app.request('/agents', { name: '小雨', role: '回环', provider: 'lab', model: 'scout' })
  const task = async (goal: string) => (await app.request('/tasks', { goal, agentId })).id
  const root = await task('工作一'), other = await task('工作二')
  const { id: child } = await app.request(`/tasks/${root}/children`, { goal: '子任务' })
  const page = (id: number, command?: string) => app.request(`/tasks/${id}/extensions`, { command })
  const personal = ['auth.json', 'models-store.json'].map(name => join(dir, 'pi-config', name))
  assert.deepEqual(personal.filter(existsSync), [])
  const result = await page(root, '/label 工作 A')
  assert.deepEqual(personal.filter(existsSync), [])
  assert.ok(result.commands.some((c: {name: string}) => c.name === 'label'))
  assert.deepEqual(result.status, ['工作 A'])
  const notices = lifecycle(result.notices, '', '工作 A')
  assert.equal(notices[0], '标记已保存')
  assert.match(notices[1], /session_shutdown.*关闭异常/)
  const inherited = await page(child)
  assert.deepEqual(inherited.status, ['工作 A'])
  lifecycle(inherited.notices, '工作 A')
  const separate = await page(other)
  assert.deepEqual(separate.status, ['没有标记'])
  lifecycle(separate.notices, '')
  await assert.rejects(page(root, '/missing'), /找不到|未知/)
  for (const [command, reason] of [['/ask', /终端/], ['/turn', /模型/], ['/broken', /命令错误/]] as const) {
    await assert.rejects(page(root, command), (error: Error) => {
      const [failure, ...closing] = error.message.split('\n')
      assert.match(failure, reason)
      const issues = lifecycle(closing, '工作 A')
      assert.match(issues[0], /session_shutdown.*关闭异常/)
      return true
    })
  }
  const draftId = crypto.randomUUID()
  const draft = await app.request(`/agents/${agentId}/extensions`, { draftId, command: '/label 私聊' })
  lifecycle(draft.notices, '', '私聊')
  assert.deepEqual(await app.request('/mail'), [])
  assert.deepEqual(calls(dir), [])
  const mail = await app.request('/mail', { agentId, requestId: 'one', question: '保存', extensionDraft: draftId })
  await app.close()
  app = await launch(dir)
  const conversation = await app.request(`/mail/${mail.id}/extensions`, {})
  assert.deepEqual(conversation.status, ['私聊'])
  lifecycle(conversation.notices, '私聊')
  const restored = await page(root)
  assert.deepEqual(restored.status, ['工作 A'])
  lifecycle(restored.notices, '工作 A')
  assert.equal(readFileSync(join(dir, 'requests.jsonl'), 'utf8'), '')
  assert.equal(existsSync(hostFile), false)
  assert.deepEqual(personal.filter(existsSync), [])
  for (const id of [child, other]) {
    const run = await app.request(`/tasks/${id}/runs`, { requestId: crypto.randomUUID(), agentId })
    await waitRun(app, run.id, r => r.status === 'succeeded')
  }
  await app.request(`/mail/${mail.id}/wake`, {})
  for (let i = 0; i < 100 && (await app.request('/mail'))[0].status === 'running'; i++) await new Promise(r => setTimeout(r, 50))
  const letters = await app.request('/mail')
  assert.deepEqual(letters.map((m: { id: number }) => m.id), [mail.id])
  const [letter] = letters
  assert.equal(letter.status, 'succeeded')
  const beforeUpdate = personal.map(file => existsSync(file) ? readFileSync(file) : undefined)
  const updated = await page(child, '/label 更新')
  lifecycle(updated.notices, '工作 A', '更新')
  const tasks = (await app.request('/desk')).tasks
  const taskStatus = (id: number) => tasks.find((t: { id: number }) => t.id === id).extensionStatus
  const status = taskStatus(root).join(' ')
  assert.match(status, /message_end.*事件异常/)
  assert.match(status, /session_shutdown.*关闭异常/)
  assert.match(status, /更新/)
  assert.deepEqual(taskStatus(child), taskStatus(root))

  // The HTTP receiver sees the tool exchange. The plugin sees only text, including the final report.
  const bodies = readFileSync(join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(bodies.map(row => {
    assert.equal(Object.hasOwn(row, 'label'), false)
    assert.equal(row.model, 'scout')
    return row.messages.at(-1).role
  }), ['user', 'tool', 'user', 'tool', 'user'])
  for (const [index, id, label, goal] of [[0, root, '工作 A', '子任务'], [2, other, '', '工作二']] as const) {
    const first = bodies[index].messages
    const second = bodies[index + 1].messages
    const input = first.at(-1).content[0].text
    assert.equal(input.split('\n')[0], '工作目标：' + goal)
    assert.deepEqual(second.slice(0, -2), first)
    const [call] = second.at(-2).tool_calls
    assert.equal(call.function.name, 'submit_delivery')
    assert.equal(second.at(-1).tool_call_id, call.id)
    const { report } = JSON.parse(call.function.arguments)
    assert.ok(report.includes(goal))
    const remaining = lifecycle(taskStatus(id), label, label, [
      ['user', label, input], ['assistant', label, ''], ['assistant', label, report],
    ])
    if (id === other) assert.deepEqual(remaining, ['没有标记'])
  }
  assert.equal(bodies[4].messages.at(-1).content[0].text, '本次问题：保存')
  assert.equal(letter.answer, '模拟邮件回复：本次问题：保存')
  assert.deepEqual(lifecycle(letter.extensionStatus, '私聊', '私聊', [
    ['user', '私聊', '保存'], ['assistant', '私聊', letter.answer],
  ]), ['私聊', '已回复'])
  assert.equal(existsSync(hostFile), false)
  personal.forEach((file, i) => assert.ok(beforeUpdate[i] ? beforeUpdate[i].equals(readFileSync(file)) : !existsSync(file)))
})
