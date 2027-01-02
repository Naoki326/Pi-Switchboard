import type { TestContext } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { serve, temporaryRoot, waitRun } from './fixture.ts'

type Reply = [name: string, args: object] | string
type Step = Reply | (() => Promise<Reply>)

// Only the model response is scripted. Git, verification and persistence run in the temporary service.
export async function submissionLab(t: TestContext, goal: string) {
  const root = temporaryRoot('delivery-proof-'), dir = join(root, 'board')
  const project = join(root, 'project'), agentDir = join(dir, 'pi-config')
  mkdirSync(project); mkdirSync(agentDir, { recursive: true })
  writeFileSync(join(project, 'README.md'), '原件')
  const replies: Step[] = []
  const requests: { tools: { function: { name: string } }[]; messages: { content: string }[] }[] = []
  const server = createServer(async (req, res) => {
    if (req.method === 'HEAD') return res.writeHead(204).end()
    requests.push(await json(req) as typeof requests[number])
    const step = replies.shift()
    const reply = typeof step === 'function' ? await step() : step
    if (!reply) return res.writeHead(400).end('意外调用')
    const id = crypto.randomUUID()
    const delta = typeof reply === 'string' ? { content: reply } : { tool_calls: [{ index: 0, id, type: 'function',
      function: { name: reply[0], arguments: JSON.stringify(reply[1]) } }] }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const chunk = (delta: object, finish_reason: string | null) => res.write('data: ' + JSON.stringify({
      id, object: 'chat.completion.chunk', model: 'scout', created: 1, choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n')
    chunk({ role: 'assistant', ...delta }, null)
    chunk({}, typeof reply === 'string' ? 'stop' : 'tool_calls')
    res.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server[Symbol.asyncDispose]())
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('未取得回环端口')
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { lab: {
    api: 'openai-completions', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'lab', models: [{ id: 'scout' }],
  } } }))
  const app = await serve(dir, agentDir, true)
  t.after(app.close)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { request } = app
  const { id: projectId } = await request('/projects', { path: project })
  for (const name of ['北辰', '青禾']) await request('/agents', { name, role: '核对范围', provider: 'lab', model: 'scout' })
  await request('/tasks', { goal, projectId })
  const task = '/tasks/1'
  let transferId = 0
  async function transfer(ownerAgentId: number) {
    const team = await request(task + '/team', { ownerAgentId, revision: transferId, participantIds: [] })
    transferId = team.teamChanges.at(-1).id
    return transferId
  }
  const ownerChangeId = await transfer(1)
  const run = async ({ taskId = 1, ...body }: { taskId?: number; [key: string]: unknown }, ...steps: Step[]) => {
    replies.push(...steps, '执行说明')
    const { id } = await request(`/tasks/${taskId}/runs`, { requestId: crypto.randomUUID(), agentId: 1, ...body })
    return waitRun(app, id, r => r.status === 'succeeded')
  }
  const submit: Step = ['submit_delivery', { report: '交付说明', evidence: '逐项比对文件' }]
  return { app, dir, run, projectId, ownerChangeId, submit, transfer, requests, replies }
}
