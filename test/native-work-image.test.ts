import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import test from 'node:test'
import { serve, temporaryRoot, waitRun } from './fixture.ts'

const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

test('单图工作只向指定回环交一次原话，模型收到副本原件，不收到图片服务登录', { timeout: 30000 }, async t => {
  const dir = temporaryRoot('work-image-')
  const project = temporaryRoot('work-project-')
  writeFileSync(join(project, 'README.md'), '一张图')
  const agentDir = join(dir, 'pi-config')
  mkdirSync(agentDir)
  const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'work-lab' } }
  const token = `lab.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.lab`
  const prompt = '一根蓝色线条'
  const requests: string[] = []
  const images: unknown[] = []
  const server = createServer(async (req, res) => {
    const body = await json(req)
    if (req.url === '/codex/images/generations' && req.headers.authorization === `Bearer ${token}` &&
        req.headers['chatgpt-account-id'] === 'work-lab') {
      images.push(body)
      return res.writeHead(200).end(JSON.stringify({ created: 1, data: [{ b64_json: png }] }))
    }
    if (req.url !== '/v1/chat/completions' || req.headers.authorization !== 'Bearer model-only') return res.writeHead(403).end()
    requests.push(JSON.stringify(body))
    const first = requests.length === 1
    const delta = first ? { role: 'assistant', tool_calls: [{ index: 0, id: 'line_once', type: 'function',
      function: { name: 'image_gen', arguments: JSON.stringify({ prompt }) } }] } : { role: 'assistant', content: '核对回执' }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n')
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: first ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: {
    lab: { api: 'openai-completions', baseUrl: origin + '/v1', apiKey: 'model-only', models: [{ id: 'scout', input: ['text', 'image'] }] },
    'openai-codex': { baseUrl: origin, apiKey: token },
  } }))
  const app = await serve(dir, agentDir, true)
  t.after(app.close)
  const { id: projectId } = await app.request('/projects', { path: project })
  const { id: agentId } = await app.request('/agents', { name: '青', role: '画图', provider: 'lab', model: 'scout' })
  await app.request('/tasks', { projectId, agentId, goal: prompt, singleImage: { prompt: hash(prompt), references: [] } })
  const input = { requestId: 'once', projectId, agentId, consultantIds: [], collaborate: false, autonomous: false }
  const { id } = await app.request('/tasks/1/runs', input)
  const run = await waitRun(app, id, r => r.status === 'succeeded')
  assert.equal((await app.request('/tasks/1/runs', input)).id, id)
  assert.equal(images.length, 1)
  assert.equal((images[0] as { prompt: string }).prompt, prompt)
  assert.equal(requests.length, 2)
  assert.ok(!requests.join('').includes(token))
  assert.match(requests[1], /已写入项目副本：generated_images/)
  assert.ok(requests[1].includes(png))
  assert.ok(run.revision)
  assert.equal(existsSync(join(project, 'generated_images')), false)
  const receipt = await app.request('/tasks/1/single-image')
  assert.equal(receipt.runId, id)
  assert.equal(receipt.digest, hash(Buffer.from(png, 'base64')))
  const usage = await app.request(`/usage/run/${id}`)
  assert.deepEqual(usage.requests.map((r: { state: string }) => r.state), ['finished', 'finished', 'finished'])
})
