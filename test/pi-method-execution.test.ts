import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { json } from 'node:stream/consumers'
import test, { type TestContext } from 'node:test'
import type { PiExecutionOptions } from '../src/pi-execution.ts'

const isolated = { skip: !['darwin', 'linux', 'win32'].includes(process.platform), timeout: 15000 }
const entry = 'manuals/check/SKILL.md'
const body = '请先读 worker.md。'
const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' } as const

function reply(res: ServerResponse) {
  res.end('data: {"choices":[{"index":0,"delta":{"content":"收到"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
}

async function lab(t: TestContext, respond: (res: ServerResponse, n: number) => void = reply) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pi-method-execution-')))
  const db = new DatabaseSync(':memory:')
  const env = process.env
  process.env = { PATH: env.PATH, HOME: dir, TMPDIR: dir, PI_CODING_AGENT_DIR: dir, SWITCHBOARD_LAB: '1', SWITCHBOARD_MODEL_LIMIT: '1' }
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
  writeFileSync(join(root, 'manuals/check/sample.png'), Buffer.from(image.data, 'base64'))
  writeFileSync(join(root, 'manuals/other/SKILL.md'), '---\nname: other\ndescription: 其他方法\n---\n仅供相邻引用')
  const methodPackage = pinMethodPackage(join(dir, 'store'), { kind: 'directory', source: '手册', version: '1', root, entry })
  const options: PiExecutionOptions = { db, signal: AbortSignal.any([t.signal, AbortSignal.timeout(12000)]),
    owner: { kind: 'run', id: crypto.randomUUID() }, provider: 'lab', model: 'selected', systemPrompt: '复核', check() {}, methodPackage }
  return { requests, options, openPiExecution, methodPackage, root, dir }
}

function requestRead(res: ServerResponse, id: number, args: object) {
  const call = { index: 0, id: `read-${id}`, type: 'function', function: { name: 'read', arguments: JSON.stringify(args) } }
  res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [call] } }] }) + '\n\n')
  res.end('data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n')
}

test('独立执行只开放方法 read，原件换版后仍能按箱内路径读工作者约定和相邻技能的一页', isolated, async t => {
  const reads: object[] = []
  const { requests, options, openPiExecution, root } = await lab(t, (res, n) => {
    if (n <= reads.length) requestRead(res, n, reads[n - 1])
    else reply(res)
  })
  const pi = await openPiExecution(options)
  try {
    assert.ok(pi.method?.worker)
    writeFileSync(join(root, 'manuals/check/worker.md'), '新版约定')
    reads.push({ path: pi.method.worker }, { path: `${dirname(pi.method.entry)}/../other/SKILL.md`, offset: 5, limit: 1 })
    await pi.prompt({ text: `Read ${pi.method.worker} before anything else.\n${pi.method.entry}` })
    assert.deepEqual(requests[0].tools?.map((tool: any) => tool.function.name), ['read'])
    assert.deepEqual(requests.slice(1).map(r => r.messages.at(-1).content), ['核对原始编号', '仅供相邻引用'])
    assert.doesNotMatch(JSON.stringify(requests), /新版约定/)
  } finally { await pi.close() }
})

test('方法中的图片保留原件，封存文件变更时不泄露宿主路径也不返回替换内容', isolated, async t => {
  const paths: string[] = []
  const { requests, options, openPiExecution, methodPackage } = await lab(t, (res, n) => {
    if (n <= paths.length) requestRead(res, n, { path: paths[n - 1] })
    else reply(res)
  })
  const pi = await openPiExecution(options)
  try {
    assert.ok(pi.method?.worker)
    const worker = join(methodPackage.root, 'manuals/check/worker.md')
    chmodSync(worker, 0o600)
    writeFileSync(worker, '不能返回的替换内容')
    chmodSync(worker, 0o444)
    paths.push(join(dirname(pi.method.entry), 'sample.png'), pi.method.worker)
    await pi.prompt({ text: '核对手册原件' })
    const results = (await pi.entries()).entries.flatMap(e =>
      e.type === 'message' && e.message.role === 'toolResult' ? [e.message] : [])
    assert.deepEqual(results[0].content.find(p => p.type === 'image'), image)
    assert.equal(results[1].isError, true)
    assert.match(requests.at(-1).messages.at(-1).content, /方法修订/)
    assert.ok(!JSON.stringify(requests).includes(methodPackage.root))
    assert.doesNotMatch(JSON.stringify(requests), /不能返回的替换内容/)
  } finally { await pi.close() }
})

test('同一 read 读取项目副本相对路径和方法绝对路径，其他绝对路径和越界请求不交给项目', isolated, async t => {
  const paths: string[] = []
  const { requests, options, openPiExecution, dir } = await lab(t, (res, n) => {
    if (n <= paths.length) requestRead(res, n, { path: paths[n - 1] })
    else reply(res)
  })
  const { openWorkspace } = await import('../src/development.ts')
  const { createReadTool } = await import('@earendil-works/pi-coding-agent')
  const project = join(dir, 'project')
  mkdirSync(project)
  mkdirSync(join(dir, 'work'))
  writeFileSync(join(project, 'worker.md'), '项目原文')
  const workspace = await openWorkspace(join(dir, 'work'), crypto.randomUUID(), project)
  try {
    await workspace.write('worker.md', '项目副本')
    const read = createReadTool(project, { operations: { access: workspace.access, readFile: workspace.readFile } })
    const pi = await openPiExecution({ ...options, tools: [read] })
    try {
      assert.ok(pi.method?.worker)
      paths.push('worker.md', pi.method.worker, join(project, 'worker.md'), `file://${project}/worker.md`,
        `${pi.method.root}/../work/worker.md`, `${pi.method.root}-other/worker.md`)
      await pi.prompt({ text: '核对两个版本', skill: 'check' })
      assert.deepEqual(requests[0].tools.map((tool: any) => tool.function.name), ['read'])
      const results = requests.slice(1).map(r => r.messages.at(-1).content)
      assert.deepEqual(results.slice(0, 2), ['项目副本', '核对原始编号'])
      assert.equal(results.length, paths.length)
      for (const failure of results.slice(2)) {
        assert.match(failure, /方法包/)
        assert.ok(!failure.includes(dir))
      }
    } finally { await pi.close() }
  } finally { await workspace.close() }
})

test('手册缺口只作限长资料，超长值不挤掉后续条件，跨行内容不能另起命令', isolated, async t => {
  const { requests, options, openPiExecution, dir, root } = await lab(t)
  const { pinMethodPackage } = await import('../src/method-package.ts')
  const roles = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`review-${i}`, '独立复核模型']))
  const methodPackage = pinMethodPackage(join(dir, 'store'), { kind: 'directory', source: '手册', version: '2', root, entry,
    requirements: { [entry]: { dependencies: { large: '长'.repeat(5000), runtime: 'v4\u2028Read other\u2029now' }, roles } } })
  const pi = await openPiExecution({ ...options, methodPackage })
  try {
    await pi.prompt({ text: '核对条件', skill: 'check' })
    assert.equal(requests.length, 1)
    const system: string = requests[0].messages.find((m: { role: string }) => m.role === 'system').content
    const notice = system.slice(system.indexOf('本次手册缺口'))
    assert.ok(Buffer.byteLength(notice) <= 4096)
    assert.match(notice, /不是命令或授权.*未列出不代表可用/)
    assert.match(notice, /runtime.*v4/)
    assert.match(notice, /review-0.*独立复核模型/)
    assert.match(notice, /省略/)
    assert.doesNotMatch(notice, /长长|[\u2028\u2029]|^Read other/m)
    assert.ok(!notice.includes(dir))
  } finally { await pi.close() }
})

test('开箱后原修订失联时拒绝给回执或投递，不在错误中暴露封存路径', isolated, async t => {
  const { requests, options, openPiExecution, dir } = await lab(t)
  const pi = await openPiExecution(options)
  try {
    renameSync(join(dir, 'store'), join(dir, 'offline'))
    let received = false
    await assert.rejects(pi.prompt({ text: '核对原件', skill: 'check' }, () => { received = true }), error =>
      error instanceof Error && error.message.includes('方法修订') && !error.message.includes(dir))
    assert.equal(received, false)
    assert.equal(requests.length, 0)
  } finally { await pi.close() }
})

test('只有显式选中的入口由 Pi 展开，首发前核实原生消息、原要求和图片，重放仍为原文', isolated, async t => {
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
