import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request as forward } from 'node:http'
import { createServer as tcpServer, type AddressInfo } from 'node:net'
import test from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { calls, launch, prepare, serve, waitRun } from './fixture.ts'

const target = { provider: 'lab', model: 'scout' }

test('网络代理只在主动测试和模型请求时连接，凭据不回显，工作、对话和直连按会话生效', async t => {
  const traffic: string[] = []
  const proxy = createServer((req, res) => {
    const url = new URL(req.url!)
    assert.equal(url.hostname, '127.0.0.1')
    assert.equal(req.headers['proxy-authorization'], 'Basic ' + Buffer.from('user:secret-marker').toString('base64'))
    traffic.push(req.method + ' ' + url.pathname)
    if (req.method === 'HEAD') {
      assert.equal(req.headers.authorization, undefined)
      return res.writeHead(204).end()
    }
    const { 'proxy-authorization': _, ...headers } = req.headers
    req.pipe(forward(url, { method: req.method, headers }, result => {
      res.writeHead(result.statusCode!, result.headers)
      result.pipe(res)
    }))
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  t.after(() => proxy[Symbol.asyncDispose]())
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const { port } = proxy.address() as AddressInfo
  const path = '/capabilities'
  const initial = await app.request(path)
  assert.deepEqual(initial.network, { mode: 'system' })
  const network = { mode: 'custom', url: `http://user:secret-marker@127.0.0.1:${port}`, noProxy: '' }
  const body = { section: 'network', revision: initial.revision, network }
  await assert.rejects(app.request(path, { ...body, network: { ...network, url: 'file:///tmp/secret-marker' } }), /HTTP/)
  const saved = await app.request(path, body)
  assert.doesNotMatch(JSON.stringify(saved), /secret-marker/)
  assert.equal(saved.network.address, `http://127.0.0.1:${port}`)
  await app.close()
  const next = await launch(app.dir)
  t.after(next.close)
  const { request } = next
  assert.deepEqual((await request(path)).network, saved.network)
  assert.deepEqual(traffic, [])
  const testPath = path + '/network/test'
  const reuse = { mode: 'custom', noProxy: '' }
  const probe = await request(testPath, { revision: saved.revision, network: reuse, target })
  assert.equal(probe.status, 204)
  assert.deepEqual(traffic, ['HEAD /'])
  assert.deepEqual(calls(app.dir), [])
  await assert.rejects(request(testPath, { revision: saved.revision, network: { ...network, url: 'http://127.0.0.1:1' }, target }), /连接失败/)
  let group: string | undefined
  const run = async () => {
    const { id } = await request('/tasks', { goal: '检查工具名单' })
    const job = await request(`/tasks/${id}/runs`, { agentId, requestId: 'run' })
    await waitRun(next, job.id, r => r.status === 'succeeded')
    const { events } = await request(`/runs/${job.id}/report`)
    assert.deepEqual(events.map((e: { tool: string }) => e.tool), ['submit_delivery'])
    const { requests } = await request(`/usage/run/${job.id}`)
    assert.deepEqual(requests.map((r: { state: string }) => r.state), ['finished', 'finished'])
    assert.notEqual(requests[0].requestId, requests[1].requestId)
    assert.doesNotMatch(JSON.stringify(requests), /secret-marker|检查工具名单|chat\/completions|127\.0\.0\.1|https?:/)
    assert.match(requests[0].source, /^[a-f0-9]{12}$/)
    group ??= requests[0].source
    assert.equal(requests[1].source, group)
  }
  await run()
  assert.equal(calls(app.dir).length, 1)
  assert.deepEqual(traffic, ['HEAD /', 'POST /v1/chat/completions', 'POST /v1/chat/completions'])
  const letter = await request('/mail', { agentId, question: '检查工具名单', requestId: 'letter' })
  await request('/mail/' + letter.id + '/wake', {})
  const end = Date.now() + 15000
  while ((await request('/mail'))[0].status === 'running' && Date.now() < end) await setTimeout(50)
  assert.equal((await request('/mail'))[0].status, 'succeeded')
  assert.deepEqual(traffic, ['HEAD /', 'POST /v1/chat/completions', 'POST /v1/chat/completions', 'POST /v1/chat/completions'])
  const { requests } = await request(`/usage/mail/${letter.id}`)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].status, 200)
  assert.equal(requests[0].source, group)
  const bypass = await request(path, { ...body, revision: saved.revision, network: { ...reuse, noProxy: '127.0.0.1' } })
  await run()
  const direct = await request(path, { ...body, revision: bypass.revision, network: { mode: 'direct' } })
  assert.deepEqual(direct.network, { mode: 'direct' })
  await run()
  assert.equal(traffic.length, 4)
  assert.equal(calls(app.dir).length, 4)
})

test('Codex 的 HTTPS 请求走自定义代理，直连跳过进程代理，跟随系统使用进程代理', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'switchboard-proxy-'))
  const agentDir = join(dir, 'pi-config')
  mkdirSync(agentDir)
  const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } }
  const endpoint = tcpServer(socket => socket.destroy())
  endpoint.listen(0, '127.0.0.1')
  await once(endpoint, 'listening')
  t.after(() => endpoint[Symbol.asyncDispose]())
  const host = '127.0.0.1:' + (endpoint.address() as AddressInfo).port
  const lab = { api: 'openai-codex-responses', baseUrl: 'https://' + host, apiKey: 'lab.' + Buffer.from(JSON.stringify(claims)).toString('base64') + '.lab', models: [{ id: 'scout' }] }
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { lab } }))
  const tunnels: string[] = []
  async function proxy(label: string) {
    const server = createServer()
    server.on('connect', (req, socket) => {
      assert.equal(req.headers.authorization, undefined)
      tunnels.push(label + ' ' + req.url)
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server[Symbol.asyncDispose]())
    return 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  }
  const app = await serve(dir, agentDir, true, false, await proxy('system'))
  t.after(app.close)
  const { request } = app
  const { revision } = await request('/capabilities')
  const probe = (mode: string) => request('/capabilities/network/test', { revision, network: { mode }, target })
  await assert.rejects(probe('direct'), /连接失败/)
  assert.deepEqual(tunnels, [])
  await assert.rejects(probe('system'), /连接失败/)
  assert.deepEqual(tunnels, ['system ' + host])
  await request('/capabilities', { revision, section: 'network', network: { mode: 'custom', url: await proxy('custom'), noProxy: '' } })
  const agent = await request('/agents', { name: '分析', role: '模拟', ...target })
  await request('/tasks', { goal: '测试代理' })
  const run = await request('/tasks/1/runs', { agentId: agent.id, requestId: 'codex' })
  await waitRun(app, run.id, r => r.status === 'failed')
  assert.ok(tunnels.length > 1)
  assert.ok(tunnels.slice(1).every(tunnel => tunnel === 'custom ' + host))
})
