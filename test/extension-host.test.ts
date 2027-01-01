import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { calls, launch, waitRun } from './fixture.ts'

const plugin = `import { appendFileSync } from 'node:fs'
export default pi => {
  let label = ''
  const show = ctx => ctx.ui.setStatus('label', ctx.ui.theme.fg('accent', label || '没有标记'))
  pi.on('session_start', (_, ctx) => {
    label = ctx.sessionManager.getEntries().findLast(e => e.customType === 'demo.label')?.data ?? ''
    appendFileSync(process.env.SWITCHBOARD_DIR + '/events', 'start ' + label + '\\n')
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
  pi.on('message_end', (_, ctx) => {
    if (label === '私聊') ctx.ui.setWidget('info', ['已回复'])
    if (label === '工作 A') throw Error('事件异常')
  })
  pi.on('session_shutdown', () => {
    appendFileSync(process.env.SWITCHBOARD_DIR + '/events', 'stop\\n')
    if (label === '工作 A') throw Error('关闭异常')
  })
}`

test('插件命令在工作和私聊中恢复各自的 Pi 条目，命令不投递，不触发模型', async t => {
  let app = await launch()
  t.after(() => app.close())
  const { dir } = app
  const folder = join(dir, 'extensions')
  mkdirSync(folder)
  writeFileSync(join(folder, 'label.ts'), plugin)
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
  assert.equal(result.notices[0], '标记已保存')
  assert.match(result.notices[1], /session_shutdown.*关闭异常/)
  assert.deepEqual((await page(child)).status, ['工作 A'])
  assert.deepEqual((await page(other)).status, ['没有标记'])
  await assert.rejects(page(root, '/missing'), /找不到|未知/)
  await assert.rejects(page(root, '/ask'), /终端/)
  await assert.rejects(page(root, '/turn'), /模型/)
  await assert.rejects(page(root, '/broken'), /命令错误/)
  const draftId = crypto.randomUUID()
  await app.request(`/agents/${agentId}/extensions`, { draftId, command: '/label 私聊' })
  assert.deepEqual(await app.request('/mail'), [])
  assert.deepEqual(calls(dir), [])
  const mail = await app.request('/mail', { agentId, requestId: 'one', question: '保存', extensionDraft: draftId })
  await app.close()
  app = await launch(dir)
  assert.deepEqual((await app.request(`/mail/${mail.id}/extensions`, {})).status, ['私聊'])
  assert.deepEqual((await page(root)).status, ['工作 A'])
  for (const id of [child, other]) {
    const run = await app.request(`/tasks/${id}/runs`, { requestId: crypto.randomUUID(), agentId })
    await waitRun(app, run.id, r => r.status === 'succeeded')
  }
  await app.request(`/mail/${mail.id}/wake`, {})
  for (let i = 0; i < 100 && (await app.request('/mail'))[0].status === 'running'; i++) await new Promise(r => setTimeout(r, 50))
  assert.equal((await app.request('/mail'))[0].status, 'succeeded')
  assert.deepEqual((await app.request('/mail'))[0].extensionStatus, ['私聊', '已回复'])
  await page(child, '/label 更新')
  const tasks = (await app.request('/desk')).tasks
  const status = tasks.find((t: { id: number }) => t.id === root).extensionStatus.join(' ')
  assert.match(status, /message_end.*事件异常/)
  assert.match(status, /session_shutdown.*关闭异常/)
  assert.match(status, /更新/)
  const bodies = readFileSync(join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(bodies.map(row => [row.label, row.messages.at(-1).role]), [
    ['工作 A', 'user'], ['工作 A', 'tool'], ['', 'user'], ['', 'tool'], ['私聊', 'user'],
  ])
  assert.deepEqual(bodies.filter(row => row.messages.at(-1).role === 'tool')
    .map(row => row.messages.at(-2).tool_calls[0].function.name), ['submit_delivery', 'submit_delivery'])
  const events = readFileSync(join(dir, 'events'), 'utf8').trim().split('\n')
  assert.equal(events.filter(e => e === 'stop').length, events.filter(e => e.startsWith('start ')).length)
})
