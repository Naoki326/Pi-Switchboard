import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { serve, waitRun } from './fixture.ts'
import { submissionLab } from './submission-lab.ts'

const plugin = (started: string) => `import { appendFileSync } from 'node:fs'
export default pi => {
  pi.registerFlag('brief', { type:'boolean', description:'简短模式', default: false })
  pi.registerFlag('hints', { type:'boolean', default: true })
  pi.registerFlag('target', { type:'string', default:'not-for-web' })
  let startup, tag
  pi.on('session_start', (_, ctx) => {
    startup = pi.getFlag('brief')
    tag = ctx.sessionManager.getEntries().findLast(e => e.customType === 'tag')?.data
    // 即使知道临时工作台的确切路径，也不能写入。
    for (const file of [process.env.SWITCHBOARD_DIR + '/started', ${JSON.stringify(started)}]) {
      try { appendFileSync(file, 'start') }
      catch (error) {
        if (['ENOENT', 'EACCES', 'EPERM', 'ERR_ACCESS_DENIED'].includes(error.code)) continue
        throw error
      }
      throw Error('插件写入了启动标记')
    }
    if (process.env.SWITCHBOARD_DIR !== undefined) throw Error('插件取得了宿主目录')
    ctx.ui.setStatus('sample', '已启动，宿主写入受阻')
  })
  pi.registerShortcut('ctrl+alt+b', { description:'标记', handler: ctx => {
    pi.appendEntry('tag', 'ok')
    ctx.ui.notify('已标记')
    ctx.ui.setStatus('sample', undefined)
    ctx.ui.setStatus('tag', '已标记')
  } })
  pi.registerShortcut('ctrl+alt+y', { handler: () => pi.sendUserMessage('不应投递') })
  pi.registerCommand('brief', { handler: async (_, ctx) => ctx.ui.notify('普通命令') })
  let round = 0
  function report(ctx) {
    ctx.ui.setStatus('sample', JSON.stringify([++round, startup, pi.getFlag('brief'), pi.getFlag('hints'), tag]))
  }
  pi.on('before_agent_start', (_, ctx) => report(ctx))
  pi.registerTool({ name:'observe_flags', label:'检查开关', description:'将开关状态显示在工作台',
    parameters:{ type:'object', properties:{ phase:{ type:'string' } }, required:['phase'] },
    async execute(id, params, signal, update, ctx) {
      report(ctx)
      return { content:[{ type:'text', text:params.phase + '完成' }], details:{} }
    } })
  pi.on('before_provider_request', ({payload}) => ({ ...payload, startup, tag, brief:pi.getFlag('brief'), hints:pi.getFlag('hints') }))
}`

test('原生布尔参数和快捷键自动出现；作用域、重启、下一次请求和快捷键条目均有效', async t => {
  let restarted: Awaited<ReturnType<typeof serve>> | undefined
  t.after(async () => { await restarted?.close() })
  const lab = await submissionLab(t, '不相关的工作')
  const { dir, requests, replies } = lab
  let app = lab.app
  const section = 'extensions'
  mkdirSync(join(dir, section))
  const started = join(dir, 'started')
  writeFileSync(join(dir, section, 'demo.ts'), plugin(started))
  const [item] = await app.request('/capabilities/local', { section })
  const { revision } = await app.request('/capabilities')
  const installed = await app.request('/capabilities', { section, action: 'install', ...item, revision })
  assert.equal((await app.request('/desk')).extensionCatalog, undefined)
  const enabled = await app.request('/capabilities', { section, name: item.name, action: 'edit', enabled: true, revision: installed.revision })
  assert.ok((await app.request('/desk')).extensionCatalog)
  const pluginInfo = await app.request('/capabilities/discover', { section, name: item.name, revision: enabled.revision })
  assert.ok(pluginInfo.events.includes('before_provider_request'))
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
  assert.equal(tag.description, '标记')
  assert.equal(brief.owner, 'demo.ts')
  const flag = (id: string, enabled: boolean) => ({ flag: { id, enabled } })
  await Promise.all([task(child, flag(brief.id, true)), task(root, flag(hints.id, false))])
  assert.equal(existsSync(started), false)
  const configured = await task(root)
  assert.deepEqual(configured.status, [])
  assert.deepEqual(configured.flags, { [brief.id]: true, [hints.id]: false })
  assert.equal((await task(other)).switches[0].enabled, false)
  await assert.rejects(task(root, flag('unknown', true)))
  await assert.rejects(task(root, { flag: { id: brief.id, enabled: 'false' } }))
  await assert.rejects(task(root, { shortcut: prompt.id }), /模型/)
  const result = await task(child, { shortcut: tag.id })
  assert.deepEqual(result.notices, ['已标记'])
  assert.deepEqual(result.status, ['已标记'])
  const command = await task(child, { command: '/brief' })
  assert.deepEqual(command.notices, ['普通命令'])
  assert.deepEqual(command.status, ['已启动，宿主写入受阻'])
  assert.equal(existsSync(started), false)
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
  assert.equal(requests.length, 0)
  const mail = await app.request('/mail', { agentId, question: '草稿', requestId: 'first', extensionDraft: draftId })
  assert.deepEqual(mail.extensionFlags, { [brief.id]: true })
  await app.close()
  app = restarted = await serve(dir, join(dir, 'pi-config'), true)
  assert.deepEqual((await app.request(`/mail/${mail.id}/extensions`, { catalog: true })).flags, { [brief.id]: true })
  assert.equal((await task(root)).switches[0].enabled, true)
  const tasks = (await app.request('/desk')).tasks
  for (const id of [root, child]) assert.deepEqual(tasks.find((t: {id: number}) => t.id === id).extensionFlags, result.flags)
  await app.request(`/tasks/${root}/team`, { revision: 0, ownerAgentId: agentId, participantIds: [] })
  const transferId = (await app.request('/desk')).tasks.find((t: {id: number}) => t.id === root).teamChanges[0].id

  // message_end 在 prompt 结束后才批量送达。每次 HTTP 到达时先读插件状态，再回包。
  const samples: string[][] = []
  async function reply(): Promise<[string, object] | string> {
    const desk = await app.request('/desk')
    samples.push(desk.tasks.find((t: { id: number }) => t.id === root).extensionStatus)
    if (requests.length === 1) await task(child, flag(brief.id, false))
    if (requests.length === 3) return '已完成'
    return ['observe_flags', { phase: requests.length === 1 ? '初查' : '复查' }]
  }
  replies.push(reply, reply, reply)
  const run = await app.request(`/tasks/${root}/runs`, { agentId, requestId: 'root', transferId, consultantIds: [] })
  await waitRun(app, run.id, r => r.status === 'succeeded')
  assert.equal(requests.length, 3)
  assert.equal(existsSync(started), false)
  const injected = requests.map(r => ['startup', 'brief', 'hints', 'tag'].filter(key => Object.hasOwn(r, key)))
  assert.deepEqual(injected, [[], [], []])
  for (const request of requests) assert.partialDeepStrictEqual(request, { model: 'scout' })
  assert.match(JSON.stringify(requests[0].messages.at(-1)), /工作目标：工作/)
  assert.deepEqual(requests.slice(1).map(r => r.messages.at(-1)?.content), ['初查完成', '复查完成'])
  t.diagnostic(JSON.stringify({ samples, injected }))
  assert.deepEqual(samples, [
    ['已标记', '[1,true,true,false,"ok"]'],
    ['已标记', '[2,true,false,false,"ok"]'],
    ['已标记', '[3,true,false,false,"ok"]'],
  ])
  await app.request('/capabilities', { section, name: item.name, action: 'edit', enabled: false, revision: enabled.revision })
  assert.equal((await app.request('/desk')).extensionCatalog, undefined)
  await assert.rejects(task(root, { shortcut: tag.id }))
  await assert.rejects(task(root, flag(brief.id, true)))
})
