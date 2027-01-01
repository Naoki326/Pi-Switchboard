import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { Socket } from 'node:net'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import type { TestContext } from 'node:test'

// The publisher owns the live HTTP socket. Commit the write but withhold its reply.
if (import.meta.main) {
  const [call, socket] = await once(process, 'message')
  assert.ok(socket instanceof Socket)
  const closed = once(socket, 'close')
  socket.resume()
  appendFileSync('calls.jsonl', JSON.stringify(call) + '\n')
  appendFileSync('publisher-pids', process.pid + '\n')
  await closed
}

export async function oneShotPublisher(t: TestContext, dir: string, root: string) {
  const config = join(dir, 'mcp.json')
  const document = JSON.parse(readFileSync(config, 'utf8'))
  const endpoint = document.mcpServers.fixture.url
  const child = fork(new URL(import.meta.url), [], { cwd: root, env: { HOME: root }, execArgv: [] })
  const exit = once(child, 'exit')
  let dispatched = false
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end()
    const body = await text(req)
    const rpc = JSON.parse(body)
    if (!dispatched && rpc.method === 'tools/call' && rpc.params.name === 'publish') {
      dispatched = true
      child.send(rpc.params, req.socket)
      return
    }
    const reply = await fetch(endpoint, { method: 'POST', body })
    res.writeHead(reply.status, { 'Content-Type': 'application/json' }).end(await reply.text())
  })
  t.after(async () => {
    server.close()
    server.closeAllConnections()
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exit
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  document.mcpServers.fixture.url = `http://127.0.0.1:${address.port}/mcp`
  writeFileSync(config, JSON.stringify(document))
  return { pid: child.pid, exit }
}
