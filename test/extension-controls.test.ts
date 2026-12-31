import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { calls, launch, waitRun } from './fixture.ts'

const plugin = `import { appendFileSync } from 'node:fs'
export default pi => {
  pi.registerFlag('brief', { type:'boolean', description:'简短模式', default: false })
  pi.registerFlag('hints', { type:'boolean', default: true })
  pi.registerFlag('target', { type:'string', default:'not-for-web' })
  let startup, tag
  pi.on('session_start', (_, ctx) => {
    startup = pi.getFlag('brief')
    tag = ctx.sessionManager.getEntries().findLast(e => e.customType === 'tag')?.data
    appendFileSync(process.env.SWITCHBOARD_DIR + '/started', 'start')
  })
  pi.registerShortcut('ctrl+alt+b', { description:'标记', handler: ctx => {
    pi.appendEntry('tag', 'ok')
    ctx.ui.notify('已标记')
    ctx.ui.setStatus('tag', '已标记')
  } })
  pi.registerShortcut('ctrl+alt+y', { handler: () => pi.sendUserMessage('不应投递') })
  pi.registerCommand('brief', { handler: async (_, ctx) => ctx.ui.notify('普通命令') })
  pi.on('before_provider_request', ({payload}) => ({ ...payload, startup, tag, brief:pi.getFlag('brief'), hints:pi.getFlag('hints') }))
}`

test('原生布尔参数和快捷键自动出现；作用域、重启、下一次请求和快捷键条目均有效', async t => {
  let during: (() => Promise<void>) | undefined
  const options = { beforeReply: async () => { const change = during; during = undefined; await change?.() } }
  let app = await launch(undefined, options)
  t.after(() => app.close())
  const { dir } = app
  const section = 'extensions'
  mkdirSync(join(dir, section))
  writeFileSync(join(dir, section, 'demo.ts'), plugin)
  const [item] = await app.request('/capabilities/local', { section })
  const { revision } = await app.request('/capabilities')
  const installed = await app.request('/capabilities', { section, action: 'install', ...item, revision })
  assert.equal((await app.request('/desk')).extensionCatalog, undefined)
  const enabled = await app.request('/capabilities', { section, name: item.name, action: 'edit', enabled: true, revision: installed.revision })
  assert.ok((await app.request('/desk')).extensionCatalog)
  const { id: agentId } = await app.request('/agents', { name: '小雨', role: '回环', provider: 'lab', model: 'scout' })
  const { id: root } = await app.request('/tasks', { goal: '工作', agentId })
  const { id: child } = await app.request(`/tasks/${root}/children`, { goal: '子任务' })
  const { id: other } = await app.request('/tasks', { goal: '独立工作', agentId })
  const task = (id: number, body: object = { catalog: true }) => app.request(`/tasks/${id}/extensions`, body)
  const catalog = await task(root)
  assert.equal(JSON.stringify(catalog).includes('not-for-web'), false)
  assert.deepEqual(catalog.switches.map((s: {name: string; enabled: boolean}) => [s.name, s.enabled]), [['brief', false], ['hints', true]])
  const [brief, hints] = catalog.switches
  const [tag, prompt] = catalog.shortcuts
  assert.equal(tag.name, 'ctrl+alt+b')
  assert.equal(brief.owner, 'demo.ts')
  const flag = (id: string, enabled: boolean) => ({ flag: { id, enabled } })
  await Promise.all([task(child, flag(brief.id, true)), task(root, flag(hints.id, false))])
  assert.equal(existsSync(join(dir, 'started')), false)
  assert.deepEqual((await task(root)).flags, { [brief.id]: true, [hints.id]: false })
  assert.equal((await task(other)).switches[0].enabled, false)
  await assert.rejects(task(root, flag('unknown', true)))
  await assert.rejects(task(root, { flag: { id: brief.id, enabled: 'false' } }))
  await assert.rejects(task(root, { shortcut: prompt.id }), /模型/)
  const result = await task(child, { shortcut: tag.id })
  assert.deepEqual(result.notices, ['已标记'])
  assert.deepEqual(result.status, ['已标记'])
  assert.deepEqual((await task(child, { command: '/brief' })).notices, ['普通命令'])
  const draft = (body: object) => app.request(`/agents/${agentId}/extensions`, body)
  assert.equal((await draft({ catalog: true })).switches[0].enabled, false)
  const profile = `/agents/${agentId}/profile`
  await app.request(profile, { ...await app.request(profile), presets: [{
    id: 'quiet', name: '无扩展', description: '', options: { flags: { 'extensions:demo.ts': false } },
  }] })
  assert.deepEqual((await draft({ catalog: true, presetId: 'quiet' })).switches, [])
  const draftId = crypto.randomUUID()
  await assert.rejects(draft({ draftId, presetId: 'quiet', shortcut: tag.id }))
  await assert.rejects(draft({ draftId, presetId: 'quiet', ...flag(brief.id, true) }))
  await draft({ draftId, ...flag(brief.id, true) })
  assert.deepEqual(calls(dir), [])
  const mail = await app.request('/mail', { agentId, question: '草稿', requestId: 'first', extensionDraft: draftId })
  assert.deepEqual(mail.extensionFlags, { [brief.id]: true })
  await app.close()
  app = await launch(dir, options)
  assert.deepEqual((await app.request(`/mail/${mail.id}/extensions`, { catalog: true })).flags, { [brief.id]: true })
  assert.equal((await task(root)).switches[0].enabled, true)
  const tasks = (await app.request('/desk')).tasks
  for (const id of [root, child]) assert.deepEqual(tasks.find((t: {id: number}) => t.id === id).extensionFlags, result.flags)
  await app.request(`/tasks/${root}/team`, { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const transferId = (await app.request('/desk')).tasks.find((t: {id: number}) => t.id === root).teamChanges[0].id
  during = async () => { await task(child, flag(brief.id, false)) }
  const run = await app.request(`/tasks/${root}/runs`, { agentId, requestId: 'root', transferId, consultantIds: [] })
  await waitRun(app, run.id, r => r.status === 'succeeded')
  const requests = readFileSync(join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(requests.length, 3)
  assert.deepEqual(requests.map(r => [r.startup, r.brief, r.hints, r.tag]), [[true, true, false, 'ok'], [true, false, false, 'ok'], [true, false, false, 'ok']])
  await app.request('/capabilities', { section, name: item.name, action: 'edit', enabled: false, revision: enabled.revision })
  assert.equal((await app.request('/desk')).extensionCatalog, undefined)
  await assert.rejects(task(root, { shortcut: tag.id }))
  await assert.rejects(task(root, flag(brief.id, true)))
})
