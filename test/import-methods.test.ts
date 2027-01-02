import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { listMethods, restoreMethod, selectMethod, type MethodChoice } from '../src/method-catalog.ts'
import { readMethodResource } from '../src/method-package.ts'
import { serve, temporaryRoot } from './fixture.ts'

const worker = 'skills/guide/worker.md'
const guide = { source: 'example/guide', version: 'v1', entry: 'skills/guide/SKILL.md',
  requirements: { 'book.md': { worker, executables: ['check'], dependencies: { bun: '1.3.5' } } } }

function fixture(t: TestContext) {
  const base = temporaryRoot('import-methods-')
  t.after(() => {
    for (const item of readdirSync(base, { recursive: true, withFileTypes: true })) {
      if (item.isDirectory()) chmodSync(join(item.parentPath, item.name), 0o700)
    }
    rmSync(base, { recursive: true })
  })
  const dir = join(base, 'desk')
  const home = join(base, 'home')
  const agent = join(base, 'pi-agent')
  const root = join(base, 'public')
  const manifest = join(base, 'sources.json')
  mkdirSync(dir)
  mkdirSync(home)
  mkdirSync(agent)
  mkdirSync(join(root, 'skills/guide'), { recursive: true })
  writeFileSync(join(root, guide.entry), '---\nname: guide\ndescription: 核对\ndisable-model-invocation: true\n---\n读手册')
  writeFileSync(join(root, worker), '第一版')
  writeFileSync(join(root, 'book.md'), '先读工作者约定')
  writeFileSync(join(root, 'check'), '#!/bin/sh\necho ran > "$HOME/ran"\n', { mode: 0o755 })
  writeFileSync(manifest, JSON.stringify([guide]))
  function run(...args: string[]) {
    const result = spawnSync(process.execPath, ['scripts/import-methods.ts', ...args], {
      env: { HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: agent, NODE_DISABLE_COMPILE_CACHE: '1' },
      encoding: 'utf8', timeout: 8000,
    })
    assert.ifError(result.error)
    return result
  }
  const cli = (...args: string[]) => run('--replace', dir, ...args)
  return { dir, home, agent, root, manifest, cli, run }
}

function choice({ name, revision }: MethodChoice) { return { name, revision } }

test('离线预置后新工作台可选完整包，换版后旧安排仍能读原约定', async t => {
  const { dir, home, root, manifest, cli } = fixture(t)
  const other = fixture(t)
  writeFileSync(join(other.root, guide.entry), '---\nname: compare\ndescription: 比对\n---\n逐项核对')
  async function install(...more: string[]) {
    const result = cli(root, manifest, ...more)
    assert.equal(result.status, 0, result.stderr)
    const app = await serve(dir, join(home, 'agent'), true)
    try {
      const rows = await app.request('/methods')
      assert.deepEqual(JSON.parse(result.stdout), rows)
      assert.ok(!result.stdout.includes(root))
      return rows
    } finally { await app.close() }
  }
  const [first, removed] = await install(other.root, other.manifest)
  assert.equal(first.name, 'guide')
  assert.equal(removed.name, 'compare')
  assert.equal(first.disableModelInvocation, true)
  assert.match(first.blockers.join('\n'), /book.md.*bun.*1.3.5/)
  assert.equal(selectMethod(dir, choice(first)).version, 'v1')
  writeFileSync(join(root, worker), '第二版')
  writeFileSync(manifest, JSON.stringify([{ ...guide, version: 'v2' }]))
  const rows = await install()
  assert.equal(rows.length, 1)
  const [next] = rows
  assert.equal(next.version, 'v2')
  assert.throws(() => selectMethod(dir, choice(removed)), /当前没有/)
  renameSync(root, root + '-offline')
  assert.notEqual(first.revision, next.revision)
  assert.throws(() => selectMethod(dir, choice(first)), /修订已变化/)
  assert.equal(readMethodResource(selectMethod(dir, choice(next)), worker).toString(), '第二版')
  assert.equal(readMethodResource(restoreMethod(dir, choice(first)), worker).toString(), '第一版')
  assert.equal(readFileSync(join(root + '-offline', worker), 'utf8'), '第二版')
  assert.deepEqual(readdirSync(home), [])
})

test('不把用户目录里的材料当成独立公开包，不读指向主目录的清单', t => {
  const { dir, home, agent, root, manifest, cli, run } = fixture(t)
  assert.equal(run('--replace', agent, root, manifest).status, 1)
  assert.deepEqual(readdirSync(agent), [])
  const piFile = join(agent, 'sources.json')
  writeFileSync(piFile, JSON.stringify([guide]))
  const privateFile = join(home, 'settings.json')
  writeFileSync(privateFile, JSON.stringify([guide]))
  const alias = join(dir, 'alias')
  symlinkSync(home, alias, 'dir')
  for (const path of [privateFile, join(alias, 'settings.json'), piFile]) {
    const result = cli(root, path)
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, /主目录/)
  }
  const installed = join(home, 'installed')
  renameSync(root, installed)
  for (const path of [installed, join(alias, 'installed')]) {
    const result = cli(path, manifest)
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stderr, /主目录/)
  }
  assert.deepEqual(readdirSync(dir), ['alias'])
})

test('拒绝把工作台写进原包或经工作台链接读写别处', t => {
  const { dir, home, root, manifest, cli, run } = fixture(t)
  const nested = join(root, 'nested')
  mkdirSync(nested)
  assert.equal(run('--replace', nested, root, manifest).status, 1)
  assert.deepEqual(readdirSync(nested), [])
  const outside = join(home, 'outside')
  writeFileSync(outside, '')
  for (const name of ['writer.sqlite', 'methods.json', 'method-packages']) {
    const path = join(dir, name)
    symlinkSync(name === 'method-packages' ? home : outside, path)
    const result = cli(root, manifest)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /链接/)
    rmSync(path)
    assert.deepEqual(readdirSync(dir), [])
  }
  assert.equal(readFileSync(outside, 'utf8'), '')
})

test('服务持有工作台时离线命令不争写，原入口仍可选', async t => {
  const { dir, home, root, manifest, cli } = fixture(t)
  assert.equal(cli(root, manifest).status, 0)
  const app = await serve(dir, join(home, 'agent'), true)
  try {
    const before = await app.request('/methods')
    writeFileSync(join(root, worker), '替换版')
    const result = cli(root, manifest)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /工作台.*占用/)
    assert.deepEqual(await app.request('/methods'), before)
  } finally { await app.close() }
})

test('拒绝空清单、路径注入、链接和同名冲突，整批失败不改变旧清单', t => {
  const { dir, home, root, manifest, cli, run } = fixture(t)
  assert.equal(cli(root, manifest).status, 0)
  const before = listMethods(dir)
  function refused(...args: string[]) {
    const result = cli(...args)
    assert.equal(result.status, 1, result.stdout)
    assert.equal(result.stdout, '')
    assert.doesNotMatch(result.stderr, /PRIVATE-SYNTHETIC/)
    assert.deepEqual(listMethods(dir), before)
  }
  assert.equal(run(dir, root, manifest).status, 1)
  refused()
  refused(root)
  refused(root, manifest, root, manifest)
  for (const body of [[], [{ ...guide, root: home }], [{ ...guide, entry: '../other/SKILL.md' }],
    [{ ...guide, requirements: { 'book.md': { worker: join(home, 'secret') } } }], [guide, { ...guide, entry: 'missing.md' }]]) {
    writeFileSync(manifest, JSON.stringify(body))
    refused(root, manifest)
  }
  writeFileSync(manifest, '["PRIVATE-SYNTHETIC"')
  refused(root, manifest)
  writeFileSync(manifest, JSON.stringify([guide]))
  const external = join(home, 'outside')
  writeFileSync(external, '外部材料')
  for (const link of [linkSync, symlinkSync]) {
    const path = join(root, 'linked')
    link(external, path)
    refused(root, manifest)
    rmSync(path)
  }
  const config = join(root, '..', 'auth.json')
  writeFileSync(config, JSON.stringify([guide]))
  refused(root, config)
  assert.equal(readFileSync(external, 'utf8'), '外部材料')
})
