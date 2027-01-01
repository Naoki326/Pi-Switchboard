import assert from 'node:assert/strict'
import { once } from 'node:events'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import type { TestContext } from 'node:test'

export async function imageReceipt(t: TestContext, dir: string) {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'consult-lab' } }
  const token = `lab.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.lab`
  const file = join(dir, 'image-receipts')
  const requests: string[] = []
  const server = createServer(async (req, res) => {
    requests.push(`${req.method} ${req.url}`)
    const body = await json(req) as { prompt: string }
    if (req.method !== 'POST' || req.url !== '/codex/images/generations' || body.prompt !== '蓝色线条' ||
        req.headers.authorization !== `Bearer ${token}` || req.headers['chatgpt-account-id'] !== 'consult-lab') {
      return res.writeHead(403).end()
    }
    appendFileSync(file, 'accepted\n')
    res.writeHead(200, { 'x-request-id': 'consult-image' }).end(JSON.stringify({ created: 1, data: [{ b64_json: png }] }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const config = join(dir, 'pi-config', 'models.json')
  const models = JSON.parse(readFileSync(config, 'utf8'))
  models.providers['openai-codex'] = { baseUrl: `http://127.0.0.1:${address.port}`, apiKey: token }
  writeFileSync(config, JSON.stringify(models))
  return { file, requests, png, token }
}
