import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { serve, temporaryRoot } from './fixture.ts'

function issuer(directory: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    binding: { directory, publicKey: publicKey.export({ type: 'spki', format: 'pem' }) },
    publish(source: string, token: string, ref: string, state = 'finished') {
      const payload = JSON.stringify(['switchboard.outbound.v1', source, token, ref, state])
      writeFileSync(join(directory, `${token}.sig`), sign(null, Buffer.from(payload), privateKey))
    },
  }
}

async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 150; i++) {
    if (await check()) return
    await delay(30)
  }
  assert.fail('等待工作台状态超时')
}

test('重启后同源私信等独立账本确认旧任务结束，已停止的排队项不补发', { timeout: 20000 }, async t => {
  const dir = temporaryRoot('receipts-')
  const signer = issuer(dir)
  const received: string[] = []
  let running = 0, peak = 0
  const provider = createServer((req, res) => {
    req.resume()
    received.push(String(req.headers['x-switchboard-attempt']))
    peak = Math.max(peak, ++running)
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': `remote-${received.length}` })
    if (received.length === 1) return res.write(': running\n\n')
    running--
    const part = { id: 'chatcmpl-next', object: 'chat.completion.chunk', created: 1, model: 'scout',
      choices: [{ index: 0, delta: { role: 'assistant', content: '答复到了' }, finish_reason: 'stop' }] }
    res.end(`data: ${JSON.stringify(part)}\n\ndata: [DONE]\n\n`)
  }).listen(0, '127.0.0.1')
  await once(provider, 'listening')
  t.after(() => { provider.closeAllConnections(); provider.close() })
  const source = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`
  const agentDir = join(dir, 'agent')
  mkdirSync(agentDir)
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: {
    lab: { api: 'openai-completions', baseUrl: source + '/v1', apiKey: 'loopback-only', models: [{ id: 'scout' }] },
  } }))
  const env = { SWITCHBOARD_MODEL_LIMIT: '1', SWITCHBOARD_MODEL_RECEIPTS: JSON.stringify([{ source, ...signer.binding }]) }
  const preload = new URL('data:text/javascript,' + encodeURIComponent(`Object.assign(process.env, ${JSON.stringify(env)})`))
  const start = () => serve(dir, agentDir, true, false, undefined, preload)
  let app = await start()
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }) })
  const { id: agentId } = await app.request('/agents', { name: '北辰', role: '核实', provider: 'lab', model: 'scout' })
  async function send(question: string) {
    const { id } = await app.request('/mail', { agentId, requestId: question, question })
    await app.request(`/mail/${id}/wake`, {})
    return id
  }
  const usage = async (id: number) => (await app.request(`/usage/mail/${id}`)).requests[0]
  const wait = (id: number, state: string) => until(async () => (await usage(id))?.state === state)
  const old = await send('长请求')
  await until(async () => (await usage(old))?.status === 200)
  await app.request(`/mail/${old}/stop`, {})
  await wait(old, 'unknown')
  await app.close()
  app = await start()
  const stopped = await send('停止这次')
  await wait(stopped, 'waiting')
  await app.request(`/mail/${stopped}/stop`, {})
  await wait(stopped, 'cancelled')
  const next = await send('继续咨询')
  await wait(next, 'waiting')
  assert.equal(received.length, 1)
  running--
  signer.publish(source, received[0], 'remote-1')
  await wait(next, 'finished')
  assert.equal((await usage(old)).state, 'finished')
  assert.equal((await usage(stopped)).sentAt, null)
  assert.equal(received.length, 2)
  assert.notEqual(received[0], received[1])
  assert.equal(peak, 1)
  await until(async () => (await app.request('/mail')).some((m: { id: number; answer: string }) => m.id === next && m.answer === '答复到了'))
})
