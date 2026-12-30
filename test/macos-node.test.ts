import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openWorkspace, type Workspace } from '../src/development.ts'

const mac = { skip: process.platform !== 'darwin', timeout: 60000 }

test('选定版本的锁文件没有匹配缓存时指出缺项与准备命令，不借用当前项目依赖', mac, async t => {
  const root = await mkdtemp(join(tmpdir(), 'unprepared-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'board')
  const project = join(root, 'project')
  await mkdir(dir)
  await mkdir(project)
  const seed = await openWorkspace(dir, crypto.randomUUID(), project)
  const lock = JSON.stringify({ name: crypto.randomUUID(), lockfileVersion: 3 })
  const hash = createHash('sha256').update(lock).digest('hex')
  const prior = await seed.write('package-lock.json', lock).then(seed.snapshot).finally(seed.close)
  await assert.rejects(async () => {
    const box = await openWorkspace(dir, crypto.randomUUID(), process.cwd(), prior)
    await box.close()
  }, new RegExp(`缺少离线依赖.*darwin-arm64-${hash}.*prepare-macos-node`))
})

test('同一版本两份副本离线并行构建，各自编译修改后的页面、运行项目测试，工具和依赖只读', mac, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'offline-')))
  const boxes: Workspace[] = []
  const previous = process.env.SB77_SECRET
  process.env.SB77_SECRET = 'host-only'
  t.after(async () => {
    if (previous === undefined) delete process.env.SB77_SECRET
    else process.env.SB77_SECRET = previous
    await Promise.all(boxes.map(box => box.close()))
    await rm(dir, { recursive: true, force: true })
  })
  const credential = join(dir, '.npmrc')
  await writeFile(credential, 'host-only')
  const path = 'web/app.tsx'
  const original = await readFile(path, 'utf8')
  const bundle = () => readFile('dist/app.js').catch(error => { if (error.code !== 'ENOENT') throw error })
  const before = await bundle()
  const first = await openWorkspace(dir, crypto.randomUUID(), process.cwd())
  boxes.push(first)
  boxes.push(await openWorkspace(dir, crypto.randomUUID(), process.cwd(), await first.snapshot()))
  const markers = ['offline-left', 'offline-right']
  const dirs = await Promise.all(boxes.map(async box => (await box.command('pwd')).text.trim()))
  const results = await Promise.all(boxes.map(async (box, i) => {
    await box.write(path, original.replace('正在读取工作区…', markers[i]))
    const probe = `
      import assert from 'node:assert/strict'
      import { openSync, readdirSync } from 'node:fs'
      import { dirname } from 'node:path'
      import { createRequire } from 'node:module'
      import React from 'react'
      assert.ok(React.version)
      assert.equal(process.arch, 'arm64')
      assert.equal(process.env.SB77_SECRET, undefined)
      const react = createRequire(import.meta.url).resolve('react')
      for (const file of [process.execPath, react, process.env.npm_execpath]) {
        assert.throws(() => openSync(file, 'r+'), { code: 'EPERM' })
      }
      assert.throws(() => readdirSync(dirname(process.execPath)), { code: 'EPERM' })
      for (const file of ${JSON.stringify([credential, join(dirs[1 - i], path), join(process.cwd(), path)])}) {
        assert.throws(() => openSync(file, 'r'), { code: 'EPERM' })
      }
      const socket = (await import('node:net')).connect(443, '192.0.2.1')
      socket.on('error', error => assert.equal(error.code, 'EPERM')).on('connect', () => assert.fail())
      console.log(process.version, process.arch, React.version)
    `
    await box.write('probe.mjs', probe)
    const pkg = JSON.parse(await box.read('package.json'))
    pkg.scripts.probe = 'node probe.mjs'
    await box.write('package.json', JSON.stringify(pkg))
    return box.command(`npm -v && esbuild --version && tsc -v && npm run probe &&
      npm run build && node --test test/mindmap.test.ts && npm run check`, undefined, 40)
  }))
  for (const [i, result] of results.entries()) {
    assert.equal(result.code, 0, result.text)
    t.diagnostic(result.text)
    const js = await boxes[i].read('dist/app.js')
    assert.ok(js.includes(markers[i]) && !js.includes(markers[1 - i]))
    assert.deepEqual((await boxes[i].snapshot()).files, ['package.json', 'probe.mjs', path])
  }
  assert.equal(await readFile(path, 'utf8'), original)
  assert.deepEqual(await bundle(), before)
})
