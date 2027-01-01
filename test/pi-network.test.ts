import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer, request as forward } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { serve, sessionFile, temporaryRoot, waitRun } from './fixture.ts'
import { simulator } from './provider.ts'

test('工作和私信共用系统回环代理，直连不走系统代理，凭据不进入原生会话或用量记录', { timeout: 20000 }, async t => {
  const dir = temporaryRoot('pi-system-proxy-')
  const lab = await simulator(dir)
  t.after(lab.close)
  const auth = Buffer.from('local:system-secret').toString('base64')
  const privateData = new RegExp(`system-secret|${auth}|lab-test-key`)
  const traffic: string[] = []
  const proxy = createServer((req, res) => {
    const url = new URL(req.url!)
    assert.equal(url.hostname, '127.0.0.1')
    const { 'proxy-authorization': token, ...headers } = req.headers
    assert.equal(token, `Basic ${auth}`)
    traffic.push(req.method + ' ' + url.pathname)
    req.pipe(forward(url, { method: req.method, headers }, response => {
      res.writeHead(response.statusCode!, response.headers)
      response.pipe(res)
    }))
  }).listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  t.after(() => proxy[Symbol.asyncDispose]())
  const port = (proxy.address() as AddressInfo).port
  const app = await serve(dir, lab.agentDir, true, false, `http://local:system-secret@127.0.0.1:${port}`)
  t.after(app.close)
  const { request } = app
  const agent = await request('/agents', { name: '北辰', role: '核对', provider: 'lab', model: 'scout' })
  const { revision } = await request('/capabilities')
  const task = await request('/tasks', { goal: '检查工具名单' })
  const job = await request(`/tasks/${task.id}/runs`, { agentId: agent.id, requestId: 'work' })
  const run = await waitRun(app, job.id, r => r.status === 'succeeded')
  async function ask(requestId: string) {
    const letter = await request('/mail', { agentId: agent.id, question: '检查工具名单', requestId })
    let mail = await request(`/mail/${letter.id}/wake`, {})
    while (mail.status === 'queued' || mail.status === 'running') {
      await delay(50, undefined, { signal: t.signal })
      mail = (await request('/mail')).find((m: { id: number }) => m.id === letter.id)
    }
    assert.equal(mail.status, 'succeeded')
    return mail
  }
  const system = await ask('system')
  const post = 'POST /v1/chat/completions'
  assert.deepEqual(traffic, [post, post, post])
  await request('/capabilities', { section: 'network', revision, network: { mode: 'direct' } })
  const direct = await ask('direct')
  assert.deepEqual(traffic, [post, post, post])
  const received = readFileSync(join(dir, 'requests.jsonl'), 'utf8').trim().split('\n')
  assert.equal(received.length, 4)
  assert.doesNotMatch(received.join('\n'), privateData)
  const records: { state: string; status: number; source: string; requestId: string }[] = []
  for (const [kind, entry, count] of [['run', run, 2], ['mail', system, 1], ['mail', direct, 1]] as const) {
    const { requests } = await request(`/usage/${kind}/${entry.id}`)
    assert.equal(requests.length, count)
    records.push(...requests)
    assert.doesNotMatch(readFileSync(sessionFile(dir, entry.sessionId!), 'utf8'), privateData)
  }
  assert.ok(records.every(r => r.state === 'finished' && r.status === 200 && r.source === records[0].source))
  assert.equal(new Set(records.map(r => r.requestId)).size, received.length)
  assert.doesNotMatch(JSON.stringify(records), privateData)
  assert.doesNotMatch(JSON.stringify(records), /检查工具名单|127\.0\.0\.1|https?:/)
})
