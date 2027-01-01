import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { json } from 'node:stream/consumers'
import test, { type TestContext } from 'node:test'
import type { PiExecutionOptions } from '../src/pi-execution.ts'

const darwin = { skip: process.platform !== 'darwin', timeout: 15000 }
const entry = 'manuals/check/SKILL.md'
const body = '请先读 worker.md。'
const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' } as const

function reply(res: ServerResponse) {
  res.end('data: {"choices":[{"index":0,"delta":{"content":"收到"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
}

async function lab(t: TestContext, respond: (res: ServerResponse, n: number) => void = reply) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-method-execution-'))
  const db = new DatabaseSync(':memory:')
  const env = process.env
  process.env = { HOME: dir, TMPDIR: dir, PI_CODING_AGENT_DIR: dir, SWITCHBOARD_LAB: '1', SWITCHBOARD_MODEL_LIMIT: '1' }
  const requests: any[] = []
  const server = createServer(async (req, res) => {
    requests.push(await json(req))
    res.setHeader('Content-Type', 'text/event-stream')
    respond(res, requests.length)
  }).listen(0, '127.0.0.1')
  t.after(() => {
    server.closeAllConnections()
    server.close()
    db.close()
    process.env = env
    for (const item of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (item.isDirectory()) chmodSync(join(item.parentPath, item.name), 0o700)
    }
    rmSync(dir, { recursive: true, force: true })
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const lab = { baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'local-only',
    models: [{ id: 'selected', input: ['text', 'image'] }] }
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { lab } }))
  const { pinMethodPackage } = await import('../src/method-package.ts')
  const { openPiExecution } = await import('../src/pi-execution.ts')
  const root = join(dir, 'source')
  mkdirSync(join(root, 'manuals/check'), { recursive: true })
  mkdirSync(join(root, 'manuals/other'))
  writeFileSync(join(root, entry), `---\nname: check\ndescription: 检验\ndisable-model-invocation: true\n---\n${body}\n`)
  writeFileSync(join(root, 'manuals/check/worker.md'), '核对原始编号')
  writeFileSync(join(root, 'manuals/other/SKILL.md'), '---\nname: other\ndescription: 其他方法\n---\n仅供相邻引用')
  const methodPackage = pinMethodPackage(join(dir, 'store'), { kind: 'directory', source: '手册', version: '1', root, entry })
  const options: PiExecutionOptions = { db, signal: AbortSignal.any([t.signal, AbortSignal.timeout(12000)]),
    owner: { kind: 'run', id: crypto.randomUUID() }, provider: 'lab', model: 'selected', systemPrompt: '复核', check() {}, methodPackage }
  return { requests, options, openPiExecution, methodPackage }
}

test('只有显式选中的入口由 Pi 展开，首发前核实原生消息、原要求和图片，重放仍为原文', darwin, async t => {
  const { requests, options, openPiExecution, methodPackage } = await lab(t)
  const pi = await openPiExecution(options)
  try {
    const text = '/skill:check 核对导出\n不要发布'
    await assert.rejects(pi.prompt({ text, skill: 'other' }))
    let received = ''
    await pi.prompt({ text, images: [image], skill: 'check' }, ({ entries, leafId, input }) => {
      assert.equal(requests.length, 0)
      const user = entries.at(-1)
      assert.ok(user?.type === 'message' && user.message.role === 'user' && user.id === leafId)
      assert.deepEqual(input, { text, skill: 'check' })
      assert.ok(pi.method)
      assert.equal(pi.method.entry, join(pi.method.root, entry))
      assert.equal(pi.method.worker, join(dirname(pi.method.entry), 'worker.md'))
      received = `<skill name="check" location="${pi.method.entry}">\nReferences are relative to ${dirname(pi.method.entry)}.\n\n${body}\n</skill>\n\n${text}`
      assert.deepEqual(user.message.content, [{ type: 'text', text: received }, image])
    })
    assert.equal(requests[0].messages.at(-1).content[0].text, received)
    assert.equal(requests[0].messages.at(-1).content[1].image_url.url, `data:image/png;base64,${image.data}`)
    assert.ok(!JSON.stringify(requests).includes(methodPackage.root))
    assert.doesNotMatch(JSON.stringify(requests), /其他方法|仅供相邻引用/)
    await pi.prompt({ text })
    assert.deepEqual(requests[1].messages.at(-1).content, [{ type: 'text', text }])
  } finally { await pi.close() }
})
