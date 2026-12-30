import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { checkGateway } from '../src/release-gateway.ts'

test('发布只连接回环网关，既核对本机入口，也拒绝外部入口缺少登录保护', async t => {
  let local = 200, external = 401, challenge = true
  const server = createServer((req, res) => {
    if (req.method !== 'HEAD' || req.url !== '/apps/switchboard/' || req.headers.authorization || req.headers.cookie) {
      return res.writeHead(400).end()
    }
    if (req.headers.host === `127.0.0.1:${port}`) return res.writeHead(local).end()
    if (challenge) res.setHeader('WWW-Authenticate', 'Basic realm="test"')
    res.writeHead(external).end()
  })
  server.listen(0, '127.0.0.1')
  t.after(() => { server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const port = address.port
  await checkGateway(port)
  external = 200
  await assert.rejects(checkGateway(port), /登录保护/)
  external = 401
  challenge = false
  await assert.rejects(checkGateway(port), /登录保护/)
  challenge = true
  local = 502
  await assert.rejects(checkGateway(port), /502/)
})
