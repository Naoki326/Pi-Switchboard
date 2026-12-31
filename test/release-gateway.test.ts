import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkGateway, readGateway } from '../src/release-gateway.ts'

test('部署沿用宿主入口，路径和端口不取自项目；仅连接回环且不发送凭据', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gateway-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  assert.equal(readGateway(dir), undefined)
  let status = 401
  const server = createServer((req, res) => {
    assert.equal(req.method, 'HEAD')
    assert.equal(req.headers.host, `portal.invalid:${port}`)
    assert.equal(req.headers.authorization, undefined)
    assert.equal(req.headers.cookie, undefined)
    assert.equal(req.url, '/tools/desk/')
    res.writeHead(status).end()
  })
  server.listen(0, '127.0.0.1')
  t.after(() => { server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const port = address.port
  const file = join(dir, 'release-gateway.json')
  await writeFile(file, JSON.stringify({ entry: `http://portal.invalid:${port}/tools/desk/` }))
  const gateway = readGateway(dir)!
  await checkGateway(gateway)
  status = 200
  await assert.rejects(checkGateway(gateway), /登录保护/)
  await writeFile(file, '{}')
  assert.throws(() => readGateway(dir))
})

test('原本本机免登录的网关仍须同时核对入口和外部登录质询', async t => {
  let local = 200, external = 401, challenge = true
  const server = createServer((req, res) => {
    if (req.method !== 'HEAD' || req.url !== '/' || req.headers.authorization || req.headers.cookie) {
      return res.writeHead(400).end()
    }
    if (req.headers.host === `localhost:${port}`) return res.writeHead(local).end()
    if (req.headers.host !== 'external.invalid') return res.writeHead(400).end()
    if (challenge) res.setHeader('WWW-Authenticate', 'Basic realm="test"')
    res.writeHead(external).end()
  })
  server.listen(0, '127.0.0.1')
  t.after(() => { server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const port = address.port
  const gateway = { entry: `http://localhost:${port}/`, externalHost: 'external.invalid' }
  await checkGateway(gateway)
  external = 200
  await assert.rejects(checkGateway(gateway), /登录保护/)
  external = 401
  challenge = false
  await assert.rejects(checkGateway(gateway), /登录保护/)
  challenge = true
  local = 502
  await assert.rejects(checkGateway(gateway), /502/)
})

test('宿主明确指定外部 200 时，两个入口都必须免登录且外部无登录质询', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gateway-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'release-gateway.json')
  let local = 200, external = 200, challenge = false
  const server = createServer((req, res) => {
    if (req.headers.host !== 'external.invalid') return res.writeHead(local).end()
    if (challenge) res.setHeader('WWW-Authenticate', 'Basic realm="test"')
    res.writeHead(external).end()
  })
  server.listen(0, '127.0.0.1')
  t.after(() => { server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const entry = `http://localhost:${address.port}/`
  const externalHost = 'external.invalid'
  for (const config of [{ entry, externalStatus: 200 }, { entry, externalHost, externalStatus: '200' }]) {
    await writeFile(file, JSON.stringify(config))
    assert.throws(() => readGateway(dir), /externalStatus/)
  }
  await writeFile(file, JSON.stringify({ entry, externalHost, externalStatus: 200 }))
  const gateway = readGateway(dir)!
  await checkGateway(gateway)
  challenge = true
  await assert.rejects(checkGateway(gateway), /免登录/)
  external = 401
  await assert.rejects(checkGateway(gateway), /401/)
  local = 502
  await assert.rejects(checkGateway(gateway), /502/)
})
