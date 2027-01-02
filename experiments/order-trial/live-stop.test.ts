import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { json } from 'node:stream/consumers'
import test from 'node:test'
import { promisify } from 'node:util'

const a = process.env.ORDER_TRIAL_TEST_A
const pkg = process.env.ORDER_TRIAL_TEST_PACKAGE

test('一次真实入口派发，墙钟到期取消工作并断开无响应的测试 HTTP 请求', {
  skip: a && pkg ? false : '须显式提供公开 A 与方法镜像，不替代真实订单验收', timeout: 45000,
}, async t => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'order-live-stop-test-')))
  const pi = join(temp, 'pi')
  mkdirSync(pi)
  const requests: { path?: string; model?: string }[] = []
  let aborted = false
  const server = createServer(async (req, res) => {
    requests.push({ path: req.url, model: (await json(req) as { model: string }).model })
    res.once('close', () => { aborted = !res.writableEnded })
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).flushHeaders()
  }).listen(0, '127.0.0.1')
  t.after(async () => {
    server.closeAllConnections()
    await server[Symbol.asyncDispose]()
    for (const item of readdirSync(temp, { recursive: true, withFileTypes: true })) {
      if (item.isDirectory() || process.platform === 'win32' && item.isFile()) chmodSync(join(item.parentPath, item.name), 0o700)
    }
    rmSync(temp, { recursive: true })
  })
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const id = 'glm-5.3-flash'
  writeFileSync(join(pi, 'models.json'), JSON.stringify({ providers: { codebuddy: {
    api: 'openai-completions', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'offline-test', models: [{ id }],
  } } }))
  const manifest = join(import.meta.dirname, 'public-pstack.json')
  const env = { HOME: temp, USERPROFILE: temp, TMPDIR: temp, TMP: temp, TEMP: temp,
    SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, PI_CODING_AGENT_DIR: pi,
    SWITCHBOARD_MAC_BROWSERS: process.env.SWITCHBOARD_MAC_BROWSERS }
  const result = await promisify(execFile)(process.execPath, [join(import.meta.dirname, 'run.ts'),
    '--live', a!, pkg!, manifest, `codebuddy/${id}`, '18', '1'], { env, timeout: 37000 }).catch(error => error)
  assert.equal(result.code, 3, result.stderr + result.stdout)
  const record = JSON.parse(result.stdout.split('EVIDENCE ')[1])
  assert.partialDeepStrictEqual(record, { kind: 'EVIDENCE', cleanup: { canceled: true, closed: true }, budget: { attempts: 1, maxAttempts: 1 } })
  assert.deepEqual(requests, [{ path: '/v1/chat/completions', model: id }])
  assert.equal(aborted, true)
  const db = new DatabaseSync(join(record.dir, 'board.sqlite'), { readOnly: true })
  try {
    const runs = db.prepare('SELECT id,status FROM runs').all()
    assert.deepEqual(runs.map(row => ({ ...row })), [{ id: record.runId, status: 'stopped' }])
  } finally { db.close() }
})
