// Run from the repository root: node test/investment-load.mjs trunk|fifo|candidate
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { launch, temporaryRoot, waitRun } from './fixture.ts'

const mode = process.argv[2]
assert.ok(['trunk', 'fifo', 'candidate'].includes(mode))
const dir = temporaryRoot('investment-load-')
process.env.PI_CODING_AGENT_DIR = join(dir, 'pi')
process.env.SWITCHBOARD_MODEL_LIMIT = '1'
const owners = new Map()
const app = await launch(dir)
try {
  const { id: agentId } = await app.request('/agents', { name: '研究员', role: '研究', provider: 'lab', model: 'scout' })
  for (const [goal, priority] of [['promise', '普通'], ['background', '低']]) {
    const task = await app.request('/tasks', { goal, priority })
    const { id } = await app.request(`/tasks/${task.id}/runs`, { agentId, requestId: goal })
    await waitRun(app, id, r => r.status === 'succeeded')
    owners.set(goal, { kind: 'run', id })
  }
  for (const question of ['mail1', 'mail2', 'mail3', 'mail4']) {
    const { id } = await app.request('/mail', { requestId: question, agentId, question })
    owners.set(question, { kind: 'mail', id })
  }
} finally { await app.close() }

const db = new DatabaseSync(join(dir, 'board.sqlite'))
const direct = { mode: 'direct' }
let send, runtime, ledger
if (mode === 'trunk') {
  // Before P09 there was no shared source limit. Exercise that exact HTTP exit.
  const tmp = mkdtempSync('test/.network-')
  try {
    const file = join(tmp, 'network.ts')
    writeFileSync(file, execFileSync('git', ['show', 'ed96c1b:src/network.ts'], { timeout: 3000 }))
    runtime = await (await import(pathToFileURL(file))).sessionRuntime(direct)
  } finally { rmSync(tmp, { recursive: true }) }
  send = (url, owner, init) => runtime.withNetwork(() => fetch(url, init))
} else {
  const { managedFetch } = await import('../src/network.ts')
  ledger = (await import('../src/outbound.ts')).outbound(db)
  if (mode === 'candidate') (await import('../src/investment.ts')).installInvestments(db, 2)
  send = (url, owner, init) => managedFetch(db, owner, direct, url, init)
}

let arrivals, open, gate, peak
const server = createServer(async (req, res) => {
  arrivals.push(req.url)
  peak = Math.max(peak, ++open)
  res.write(req.url)
  await gate.promise
  open--
  res.end('!')
}).listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = `http://127.0.0.1:${server.address().port}`
const load = [...owners.keys()]
let failed = 0
try {
  for (let round = 1; round <= 100; round++) {
    arrivals = []
    open = peak = 0
    gate = Promise.withResolvers()
    const request = key => send(`${origin}/${round}/${key}`, owners.get(key) ?? { kind: 'trial', id: round },
      { method: 'POST', signal: AbortSignal.timeout(5000) })
    const check = async (key, response) => {
      assert.equal(response.status, 200)
      assert.equal(await response.text(), `/${round}/${key}!`)
    }
    const held = await request('held')
    const pending = load.map(async key => check(key, await request(key)))
    if (ledger) for (const owner of owners.values()) assert.equal(ledger.history(owner).at(-1).state, 'waiting')
    gate.resolve()
    await check('held', held)
    await Promise.all(pending)
    const [first, ...order] = arrivals.map(path => path.split('/').at(-1))
    assert.equal(first, 'held')
    assert.deepEqual(order.toSorted(), load.toSorted())
    const promise = order.indexOf('promise') + 1
    const mail = order.indexOf('mail1') + 1
    if (mail !== 1 || promise > 3 || peak !== 1) failed++
    console.log(JSON.stringify({ mode, round, order, mail, promise, peak }))
  }
  console.error({ mode, rounds: 100, failed })
  if (mode === 'candidate') assert.equal(failed, 0)
} finally {
  server.closeAllConnections()
  server.close()
  await runtime?.dispose()
  db.close()
  rmSync(dir, { recursive: true })
}
