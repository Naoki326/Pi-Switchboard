import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { json } from 'node:stream/consumers'
import test from 'node:test'
import { parseSkillBlock } from '@earendil-works/pi-coding-agent'
import { registerMethods } from '../src/method-catalog.ts'
import { serve, temporaryRoot, waitRun } from './fixture.ts'

type Message = { role: string; content: string | { text: string }[] }
const text = ({ content }: Message) => typeof content === 'string' ? content : content.map(part => part.text).join('')

test('同一 Pi 会话展开原方法，实读工作者说明和宿主 Skill，不把缺失能力当成可用', { timeout: 30000 }, async t => {
  const dir = temporaryRoot('switchboard-host-skill-')
  const agentDir = join(dir, 'pi-config')
  const root = join(dir, 'source')
  const entry = 'skills/field-check/SKILL.md'
  mkdirSync(join(root, dirname(entry)), { recursive: true })
  mkdirSync(agentDir)
  writeFileSync(join(root, entry), '---\nname: field-check\ndescription: 隔离核对用方法\ndisable-model-invocation: true\n---\n原方法要求先阅读 worker.md，再对照原始输入。')
  writeFileSync(join(root, dirname(entry), 'worker.md'), '原方法的工作者约定 17-B')

  const requests: {
    messages: Message[]
    tools: { function: { name: string; parameters: { properties: { name?: { const: string } } } } }[]
  }[] = []
  const server = createServer(async (req, res) => {
    if (req.method === 'HEAD') return res.writeHead(204).end()
    const request = await json(req) as typeof requests[number]
    requests.push(request)
    const first = requests.length === 1 && parseSkillBlock(text(request.messages.at(-1)!))
    const call = first ? { name: 'read', arguments: { path: join(dirname(first.location), 'worker.md') } }
      : requests.length === 2 ? { name: 'load_skill', arguments: { name: 'switchboard-host' } } : undefined
    res.setHeader('Content-Type', 'text/event-stream')
    const send = (delta: object, finish_reason: string | null = null) =>
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
    if (call) {
      send({ tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] })
      send({}, 'tool_calls')
    } else send({ content: '完成隔离读取' }, 'stop')
    res.end('data: [DONE]\n\n')
  }).listen(0, '127.0.0.1')
  let app: Awaited<ReturnType<typeof serve>> | undefined
  t.after(async () => {
    try { await app?.close() } finally {
      server.closeAllConnections()
      await server[Symbol.asyncDispose]()
      for (const item of readdirSync(dir, { recursive: true, withFileTypes: true })) {
        if (item.isDirectory()) chmodSync(join(item.parentPath, item.name), 0o700)
      }
      rmSync(dir, { recursive: true, force: true })
    }
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { lab: {
    api: 'openai-completions', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'local-only', models: [{ id: 'scout' }],
  } } }))
  app = await serve(dir, agentDir, true)
  const [{ name, revision }] = registerMethods(dir, [{ kind: 'directory', root, entry, source: 'examples/field-check', version: '1',
    requirements: { [entry]: { roles: { auditor: 'isolated-v2' } } } }])
  const capabilities = await app.request('/capabilities')
  await app.request('/capabilities', { section: 'skills', action: 'add', revision: capabilities.revision, enabled: true,
    markdown: '---\nname: unrelated\ndescription: 不属于此次方法\n---\n不应进入本轮' })
  const agent = await app.request('/agents', { name: '核对成员', role: '独立核对', provider: 'lab', model: 'scout' })
  const task = await app.request('/tasks', { goal: '核对本轮可用的方法材料' })
  const { id } = await app.request(`/tasks/${task.id}/runs`, { agentId: agent.id, requestId: 'selected-method', method: { name, revision } })
  const run = await waitRun(app, id, r => r.status === 'succeeded')
  assert.equal(run.promptDeliveryState, 'received')
  assert.equal(requests.length, 3)
  const [initial, afterWorker, afterCompanion] = requests
  const method = parseSkillBlock(text(initial.messages.at(-1)!))
  assert.equal(method?.name, 'field-check')
  assert.match(method.content, /原方法要求先阅读 worker.md/)
  const system = initial.messages.filter(m => m.role === 'system').map(text).join('\n')
  assert.match(system, /load_skill\(\{"name":"switchboard-host"\}\)/)
  assert.match(system, /本轮已声明的配套操作：submit_delivery。/)
  assert.match(system, /需要角色模型 auditor isolated-v2（未核实）/)
  assert.doesNotMatch(system, /returnCode/)
  assert.equal(initial.tools.find(t => t.function.name === 'load_skill')?.function.parameters.properties.name?.const, 'switchboard-host')
  assert.ok(!initial.tools.some(t => ['dispatch_team', 'consult', 'request_review', 'complete_task'].includes(t.function.name)))
  assert.doesNotMatch(JSON.stringify(requests), /unrelated|不应进入本轮/)

  const worker = afterWorker.messages.at(-1)
  assert.equal(worker?.role, 'tool')
  assert.equal(text(worker), '原方法的工作者约定 17-B')
  const companion = afterCompanion.messages.at(-1)
  assert.equal(companion?.role, 'tool')
  assert.match(text(companion), /`dispatch_team` 成功只表示已登记。结束本轮/)
  assert.match(text(companion), /`submit_delivery\(\{report,evidence\}\)`/)
  assert.match(text(companion), /自己的复查不能当成独立复核，读到手册不能当成已运行或已验证/)
  assert.doesNotMatch(JSON.stringify(initial), /自己的复查不能当成独立复核/)
})
