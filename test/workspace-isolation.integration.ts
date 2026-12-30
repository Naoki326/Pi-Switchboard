import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { openWorkspace } from '../src/development.ts'
import { historyPath } from '../src/versions.ts'

async function copies(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workspace-')))
  const project = join(root, 'project')
  const dir = join(root, 'data')
  await mkdir(project)
  await mkdir(dir)
  await writeFile(join(project, 'message'), 'source')
  await writeFile(join(project, 'old'), 'move')
  await writeFile(join(project, 'asset'), Buffer.from([0, 255, 1]))
  const seed = await openWorkspace(dir, crypto.randomUUID(), project)
  const prior = await seed.snapshot().finally(seed.close)
  await writeFile(join(project, 'message'), 'host')
  const opening = [1, 2, 3].map(() => openWorkspace(dir, crypto.randomUUID(), project, prior))
  t.after(async () => {
    const results = await Promise.allSettled(opening)
    await Promise.all(results.map(result => result.status === 'fulfilled' && result.value.close()))
    await rm(root, { recursive: true, force: true })
  })
  const boxes = await Promise.all(opening)
  return { root, project, dir, prior, boxes }
}

test('同源三份：两份改写、改名、删除和二进制新增；取消一份不影响其余副本', {
  skip: !['win32', 'darwin'].includes(process.platform), timeout: 30000,
}, async t => {
  const { project, prior, boxes: [a, b, c] } = await copies(t)
  await a.write('message', 'A')
  assert.equal((await a.command('mv old moved && rm asset')).code, 0)
  assert.equal((await b.command('printf B > message')).code, 0)
  await b.write('new', Buffer.from([128, 0, 255]))
  const controller = new AbortController()
  const running = a.command('echo running; sleep 3; touch late', controller.signal, undefined, () => controller.abort())
  await Promise.all([assert.rejects(running, /aborted/i), b.write('old', 'still running')])
  assert.equal((await a.command('test ! -e late && test ! -e old && test ! -e asset')).code, 0)
  assert.equal(await a.read('moved'), 'move')
  assert.equal(await b.read('old'), 'still running')
  assert.deepEqual(await b.readFile('new'), Buffer.from([128, 0, 255]))
  assert.deepEqual(await c.readFile('asset'), Buffer.from([0, 255, 1]))
  assert.deepEqual(await Promise.all([a, b, c].map(box => box.read('message'))), ['A', 'B', 'source'])
  assert.deepEqual((await a.snapshot()).files, ['asset', 'message', 'moved', 'old'])
  assert.deepEqual((await b.snapshot()).files, ['message', 'new', 'old'])
  assert.equal((await c.snapshot()).tree, prior.tree)
  assert.equal(await readFile(join(project, 'message'), 'utf8'), 'host')
  if (process.platform === 'darwin') {
    const path = (await a.command('pwd')).text.trim()
    assert.ok((await stat(path)).isDirectory())
    await a.close()
    await assert.rejects(stat(path), { code: 'ENOENT' })
    assert.equal(await b.read('message'), 'B')
  }
})

async function control(host: string, port: number) {
  const socket = net.connect({ host, port, signal: AbortSignal.timeout(3000) })
  try {
    await once(socket, 'connect')
    return socket.remoteAddress!
  } finally { socket.destroy() }
}

// Executed only via Workspace.command, once as the command and again in its child.
const probe = `
const fs = require('node:fs'), net = require('node:net')
const { files, port, external } = JSON.parse(fs.readFileSync('targets'))
const connect = (host, port) => new Promise(resolve => {
  const s = net.connect({ host, port })
  s.setTimeout(1000, () => { s.destroy(); resolve('timeout') })
  s.on('connect', () => { s.destroy(); resolve('connected') })
  s.on('error', err => resolve(err.code))
})
async function check() {
  const result = files.map(path => ['r', 'r+'].map(mode => {
    try { fs.closeSync(fs.openSync(path, mode)); return 'allowed' } catch (e) { return e.code }
  }))
  console.log(JSON.stringify([process.env.SB72_SECRET ?? 'absent', result, await connect('127.0.0.1', port), await connect(external, 443)]))
  if (!process.argv[2]) require('node:child_process').execFileSync(process.execPath, ['probe.cjs', 'child'], {stdio:'inherit'})
}
check()`

test('工作区命令、子进程及文件工具拒绝原件、凭据、相邻副本、私库；拒绝在线的宿主和外网', {
  skip: process.platform !== 'darwin', timeout: 30000,
}, async t => {
  const { project, root, dir, prior, boxes: [a, b] } = await copies(t)
  const server = net.createServer(socket => socket.end())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close() })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const { port } = address
  await control('127.0.0.1', port)
  const external = await control('nodejs.org', 443)
  const credential = join(root, 'credential')
  await writeFile(credential, 'private')
  const files = [join(project, 'message'), credential, join((await b.command('pwd')).text.trim(), 'message'),
    join(await historyPath(dir, prior.root), 'HEAD')]
  const original = await Promise.all(files.map(file => readFile(file)))
  const previous = process.env.SB72_SECRET
  process.env.SB72_SECRET = 'host-only'
  t.after(() => { if (previous === undefined) delete process.env.SB72_SECRET; else process.env.SB72_SECRET = previous })
  await a.write('targets', JSON.stringify({ files, port, external }))
  await a.write('probe.cjs', probe)
  const { code, text } = await a.command('exec node probe.cjs')
  assert.equal(code, 0, text)
  t.diagnostic(`${external}: ${text}`)
  const expected = ['absent', files.map(() => ['EPERM', 'EPERM']), 'EPERM', 'EPERM']
  assert.deepEqual(text.trim().split('\n').map(row => JSON.parse(row)), [expected, expected])
  await control(external, 443)
  for (const [i, file] of files.entries()) {
    const link = 'link' + i
    assert.equal((await a.command(`ln -s '${file.replaceAll("'", "'\\''")}' ${link}`)).code, 0)
    await assert.rejects(a.readFile(link), /Operation not permitted|Permission denied/)
    await assert.rejects(a.write(link, 'changed'), /Operation not permitted|Permission denied/)
    assert.deepEqual(await readFile(file), original[i])
  }
})
