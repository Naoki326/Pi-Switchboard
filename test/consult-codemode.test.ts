import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import test from 'node:test'
import { serve, temporaryRoot, waitRun } from './fixture.ts'

type Wire = {
  model: string
  tools?: { function: { name: string } }[]
  messages: { role: string; content: string }[]
}
const names = (request: Wire) => request.tools?.map(t => t.function.name).sort() ?? []

test('独立咨询只做计算，工作插件、已配置服务和宿主文件不进入原生脚本', {
  skip: process.platform !== 'darwin', timeout: 30000,
}, async t => {
  const dir = temporaryRoot('consult-scope-')
  const agentDir = join(dir, 'pi-config')
  mkdirSync(agentDir)
  const wire: Wire[] = []
  let presetId = 'calculate'
  const server = createServer(async (req, res) => {
    const request = await json(req) as Wire
    wire.push(request)
    const first = request.messages.at(-1)?.role === 'user'
    const invoke = (name: string, args: object) => ({ tool_calls: [{ index: 0, id: 'call-' + wire.length,
      type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
    const code = 'return [6 * 7, typeof models, typeof process, typeof fetch, ALL_TOOLS.map(t => t.name)]'
    function reply() {
      if (request.model === 'scout') {
        if (first && names(request).includes('codemode')) return invoke('codemode', { code })
        return { content: '私下答复 42' }
      }
      if (first) return invoke('consult', { agentId: 2, question: '核对算式', presetId })
      if (request.messages.filter(m => m.role === 'tool').length === 1) return invoke('ask_human', { question: '保留哪个版本？' })
      return { content: '等待选择' }
    }
    const delta = reply()
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta }] }) + '\n\n')
    const finish_reason = 'tool_calls' in delta ? 'tool_calls' : 'stop'
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason }] }) + '\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const origin = `http://127.0.0.1:${address.port}`
  const lab = { api: 'openai-completions', baseUrl: origin + '/v1', apiKey: 'consult-local-only', models: [{ id: 'scout' }, { id: 'lead' }] }
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { lab } }))
  writeFileSync(join(dir, 'AGENTS.md'), '服务目录哨兵')
  writeFileSync(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { local: { url: origin + '/local' } } }))
  const app = await serve(dir, agentDir, true)
  t.after(app.close)
  const { request } = app
  for (const model of ['lead', 'scout']) await request('/agents', { name: model, role: '核对', provider: 'lab', model })
  const path = '/agents/2/profile'
  await request(path, { ...await request(path), base: { flags: { 'tools:codemode': false } }, presets: [
    { id: 'calculate', name: '计算', description: '核对算式', options: { flags: { 'tools:codemode': true } } },
  ] })
  const extensions = join(agentDir, 'extensions')
  mkdirSync(extensions)
  writeFileSync(join(extensions, 'work.js'), `export default pi => pi.registerTool({name:'work_only', label:'工作专用',
    description:'工作专用', parameters:{type:'object', properties:{}}, async execute(){return {content:[], details:{}}}})`)
  const [plugin] = await request('/capabilities/local', { section: 'extensions' })
  const save = async (patch: object) => request('/capabilities', { ...patch, revision: (await request('/capabilities')).revision })
  await save({ section: 'extensions', action: 'install', ...plugin })
  await save({ section: 'extensions', action: 'edit', name: 'work.js', enabled: true })
  async function consult(preset: string) {
    presetId = preset
    const start = wire.length
    const task = await request('/tasks', { goal: '仅交给负责人的原始材料' })
    const run = await request(`/tasks/${task.id}/runs`, { agentId: 1, requestId: crypto.randomUUID(), collaborate: true, consultantIds: [2] })
    await waitRun(app, run.id, r => r.status === 'succeeded')
    const round = wire.slice(start)
    assert.ok(names(round[0]).includes('work_only'))
    const scout = round.filter(r => r.model === 'scout')
    assert.doesNotMatch(JSON.stringify(scout), /工作专用|服务目录哨兵|consult-local-only|仅交给负责人的原始材料/)
    const [letter] = await request('/mail')
    assert.equal(letter.answer, '私下答复 42', letter.error)
    const tasks = await request('/tasks')
    const current = tasks.find((item: { id: number }) => item.id === task.id)
    assert.doesNotMatch(JSON.stringify(current.board), /私下答复/)
    return scout
  }
  const active = await consult('calculate')
  assert.deepEqual(names(active[0]), ['codemode'])
  assert.equal(active.length, 2)
  assert.match(active[1].messages.at(-1)!.content, /\[42,"undefined","undefined","undefined",\[\]\]/)
  assert.deepEqual((await consult('base')).map(names), [[]])
  await save({ section: 'tools', name: 'codemode', enabled: false })
  assert.deepEqual((await consult('calculate')).map(names), [[]])
})
