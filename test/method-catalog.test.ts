import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { listMethods, registerMethods, restoreMethod, selectMethod, type MethodChoice } from '../src/method-catalog.ts'
import { methodBlockers, readMethodResource } from '../src/method-package.ts'
import { sessionPreferences } from '../src/capabilities.ts'
import { serve, temporaryRoot } from './fixture.ts'

const markdown = '---\nname: guide\ndescription: 核验\ndisable-model-invocation: true\n---\n先读工作者约定'
const worker = 'skills/guide/worker.md'

function fixture(t: TestContext) {
  const base = temporaryRoot('method-catalog-')
  t.after(() => {
    for (const item of readdirSync(base, { recursive: true, withFileTypes: true })) {
      if (item.isDirectory()) chmodSync(join(item.parentPath, item.name), 0o700)
    }
    rmSync(base, { recursive: true })
  })
  const dir = join(base, 'desk')
  const root = join(base, 'public')
  mkdirSync(dir)
  mkdirSync(join(root, 'skills/guide'), { recursive: true })
  const entry = 'skills/guide/SKILL.md'
  writeFileSync(join(root, entry), markdown)
  writeFileSync(join(root, worker), '第一版')
  return { dir, source: { kind: 'directory' as const, source: 'example/guide', version: 'v1', root, entry } }
}

function choice({ name, revision }: MethodChoice) { return { name, revision } }

test('换版后新选择必须刷新，旧安排仍从本工作台取回原约定', t => {
  const { dir, source } = fixture(t)
  assert.deepEqual(listMethods(dir), [])
  const [first] = registerMethods(dir, [source])
  assert.equal(first.name, 'guide')
  assert.equal(first.disableModelInvocation, true)
  assert.match(first.blockers.join('\n'), /未记录手册要求/)
  assert.deepEqual(registerMethods(dir, [source]), [first])
  writeFileSync(join(source.root, worker), '第二版')
  const read = (pkg: ReturnType<typeof selectMethod>) => readMethodResource(pkg, worker).toString()
  assert.equal(read(selectMethod(dir, choice(first))), '第一版')
  const [second] = registerMethods(dir, [source])
  assert.notEqual(first.revision, second.revision)
  renameSync(source.root, source.root + '-offline')
  assert.deepEqual(listMethods(dir), [second])
  assert.throws(() => selectMethod(dir, choice(first)), /guide.*修订/)
  assert.equal(read(selectMethod(dir, choice(second))), '第二版')
  registerMethods(dir, [])
  assert.throws(() => selectMethod(dir, choice(second)), /guide/)
  assert.equal(read(restoreMethod(dir, choice(first))), '第一版')
  assert.throws(() => restoreMethod(fixture(t).dir, choice(first)), /guide/)
})

test('同名预置冲突不改变原清单，未登记成功的修订不能恢复', t => {
  const { dir, source } = fixture(t)
  const [first] = registerMethods(dir, [source])
  const single = { kind: 'single' as const, source: 'example/text', version: '2', markdown: markdown.replace('先读工作者约定', '核对末行') }
  const [other] = registerMethods(fixture(t).dir, [single])
  assert.throws(() => registerMethods(dir, [single, source]), /同名.*guide/)
  assert.deepEqual(listMethods(dir), [first])
  assert.throws(() => restoreMethod(dir, choice(other)), /guide/)
  const [next] = registerMethods(dir, [single])
  const pkg = selectMethod(dir, choice(next))
  assert.equal(pkg.kind, 'single')
  assert.equal(readMethodResource(pkg, pkg.entry).toString(), single.markdown)
  assert.throws(() => readMethodResource(pkg, worker))
})

test('只接受名称和完整修订，拒绝额外路径、错名和被替换的原件', t => {
  const { dir, source } = fixture(t)
  const [first] = registerMethods(dir, [source])
  const valid = choice(first)
  for (const resolve of [selectMethod, restoreMethod]) {
    for (const bad of [null, 'guide', { ...valid, root: source.root }, { ...valid, revision: '../other' }]) {
      assert.throws(() => resolve(dir, bad as MethodChoice), /方法选择无效/)
    }
    assert.throws(() => resolve(dir, { ...valid, name: 'other' }), /other/)
  }
  const pkg = selectMethod(dir, valid)
  chmodSync(join(pkg.root, worker), 0o600)
  writeFileSync(join(pkg.root, worker), '已替换')
  for (const resolve of [selectMethod, restoreMethod]) assert.throws(() => resolve(dir, valid), /无法核实方法 guide/)
})

test('即使只找到有效技能，用户主目录和 Pi 配置树也不是独立材料目录', t => {
  const { dir, source } = fixture(t)
  const script = `
    import { registerMethods } from ${JSON.stringify(new URL('../src/method-catalog.ts', import.meta.url).href)}
    const [dir, input] = process.argv.slice(1)
    registerMethods(dir, [JSON.parse(input)])
  `
  const link = join(dir, 'alias')
  symlinkSync(join(source.root, '..'), link, 'dir')
  const alias = { ...source, root: join(link, 'public') }
  for (const [env, input] of [
    [{ HOME: source.root }, source],
    [{ HOME: dir, PI_CODING_AGENT_DIR: source.root }, source],
    [{ HOME: source.root }, alias],
  ] as const) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, dir, JSON.stringify(input)], {
      env: { ...env, NODE_DISABLE_COMPILE_CACHE: '1' }, encoding: 'utf8', timeout: 5000,
    })
    assert.notEqual(child.status, 0)
    assert.match(child.stderr, /独立材料目录/)
    assert.deepEqual(listMethods(dir), [])
  }
})

test('预置来源、版本和要求中的宿主绝对路径不能进入公开清单', t => {
  const { dir, source } = fixture(t)
  for (const change of [
    { source: source.root }, { version: 'file://' + source.root },
    { requirements: { 'book.md': { dependencies: { bun: join(dir, 'bin/bun') } } } },
  ]) {
    assert.throws(() => registerMethods(dir, [{ ...source, ...change }]), /路径/)
  }
  assert.deepEqual(listMethods(dir), [])
})

test('只有可执行脚本的手册静态核对通过，工作台仍标出产品箱的直接运行限制', async t => {
  const { dir, source } = fixture(t)
  writeFileSync(join(source.root, 'verify.md'), '直接运行脚本')
  writeFileSync(join(source.root, 'read.md'), '只读脚本')
  writeFileSync(join(source.root, 'verify.sh'), '#!/bin/sh\nexit 42\n', { mode: 0o755 })
  const [entry] = registerMethods(dir, [{ ...source, requirements: {
    'verify.md': { executables: ['verify.sh'] },
    'read.md': { files: ['verify.sh'], executables: [] },
  } }])
  const pkg = selectMethod(dir, choice(entry))
  assert.deepEqual(methodBlockers(pkg, 'verify.md', {}), [])
  assert.deepEqual(methodBlockers(pkg, 'read.md', {}), [])
  const app = await serve(dir, join(dir, 'pi-config'), true)
  try {
    const [row] = await app.request('/methods')
    assert.deepEqual(row, entry)
    const limitation = ['darwin', 'linux', 'win32'].includes(process.platform) ? '当前 Pi 沙盒不能直接运行' : '当前平台的 Pi 沙盒尚未核实直接运行能力'
    const reason = `脚本 verify.sh 已封存，${limitation}`
    assert.deepEqual(row.handbookGaps, [{ book: 'verify.md', reasons: [reason] }])
    assert.deepEqual(row.blockers, [`verify.md ${reason}`])
    assert.equal(readMethodResource(selectMethod(dir, choice(entry)), 'read.md').toString(), '只读脚本')
  } finally { await app.close() }
})

test('工作台只公布预置入口和各手册的缺口，不接收客户指定的目录', async t => {
  const { dir, source } = fixture(t)
  const app = await serve(dir, join(dir, 'pi-config'), true)
  try {
    assert.deepEqual(await app.request('/methods'), [])
    writeFileSync(join(source.root, 'check.md'), '私有手册正文')
    const [first] = registerMethods(dir, [{ ...source, requirements: {
      'check.md': { worker, roles: { reviewer: 'independent' }, dependencies: { bun: '1.3.5' } },
      'repair.md': { files: ['missing.txt'] },
    } }])
    const rows = await app.request('/methods?root=' + encodeURIComponent(dir))
    assert.deepEqual(rows, [first])
    const [{ blockers, handbookGaps, ...entry }] = rows
    assert.deepEqual(handbookGaps, [
      { book: 'check.md', reasons: [
        { kind: 'dependencies', name: 'bun', expected: '1.3.5' },
        { kind: 'roles', name: 'reviewer', expected: 'independent' },
      ] },
      { book: 'repair.md', reasons: ['无法读取手册 repair.md', '无法读取资源 missing.txt'] },
    ])
    assert.deepEqual(entry, { name: 'guide', revision: first.revision, source: 'example/guide', version: 'v1',
      kind: 'directory', disableModelInvocation: true })
    assert.match(blockers.join('\n'), /check.md.*bun.*1.3.5/)
    assert.match(blockers.join('\n'), /check.md.*reviewer.*independent/)
    assert.match(blockers.join('\n'), /repair.md.*missing.txt/)
    assert.ok(!JSON.stringify(rows).includes(source.root))
    assert.ok(!JSON.stringify(rows).includes(dir))
    assert.doesNotMatch(JSON.stringify(rows), /私有手册正文|先读工作者约定/)
    await assert.rejects(app.request('/methods', { ...source, root: dir }))
    const pkg = selectMethod(dir, choice(first))
    chmodSync(join(pkg.root, worker), 0o600)
    await assert.rejects(app.request('/methods'), (error: Error) => error.message.includes('guide') && !error.message.includes(dir))
  } finally { await app.close() }
})

test('本机导入只留下扫描记录，旧工具只能取已启用单文件，不能选择预置包或其他目录', async t => {
  const { dir, source } = fixture(t)
  const agent = join(dir, 'pi-config')
  const local = join(agent, 'skills/scan')
  mkdirSync(local, { recursive: true })
  writeFileSync(join(local, 'SKILL.md'), '---\nname: scan\ndescription: 依赖同目录\n---\n读 worker.md')
  const app = await serve(dir, agent, true)
  try {
    const section = 'skills'
    const { markdown } = await app.request('/capabilities/local', { section, index: 0, name: 'scan' })
    const add = { section, action: 'add', enabled: true }
    const initial = await app.request('/capabilities')
    const scanned = await app.request('/capabilities', { ...add, revision: initial.revision, source: '本机 Pi', markdown, root: agent })
    assert.deepEqual(await app.request('/methods'), [])
    const single = '---\nname: check\ndescription: 核对\n---\n逐项检查'
    const saved = await app.request('/capabilities', { ...add, revision: scanned.revision, source: '文件', markdown: single })
    const [manual] = registerMethods(dir, [source])
    assert.deepEqual(await app.request('/methods'), [manual])
    assert.deepEqual(await app.request('/capabilities'), saved)
    const [tool] = sessionPreferences(dir).tools
    const load = (name: string) => tool.execute('call', { name }, undefined, undefined, {} as never)
    await assert.rejects(load('scan'), /未核实|单文件/)
    await assert.rejects(load('guide'), /没有/)
    assert.doesNotMatch(tool.description, /guide|依赖同目录/)
    assert.match(tool.description, /单文件/)
    const result = await load('check')
    assert.match(JSON.stringify(result.content), /逐项检查/)
    await app.request('/capabilities', { ...add, revision: saved.revision, markdown: single.replace('name: check', 'name: guide') })
    const [conflict] = sessionPreferences(dir).tools
    assert.doesNotMatch(conflict.description, /guide/)
    await assert.rejects(conflict.execute('call', { name: 'guide' }, undefined, undefined, {} as never), /同名.*guide/)
    assert.equal(selectMethod(dir, choice(manual)).disableModelInvocation, true)
    assert.deepEqual(sessionPreferences(dir, {}, true).tools, [])
  } finally { await app.close() }
})
