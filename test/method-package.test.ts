import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { methodBlockers, openMethodPackage, pinMethodPackage, readMethodResource, type MethodSource } from '../src/method-package.ts'

const entry = 'skills/guide/SKILL.md'
const neighbor = 'skills/check/SKILL.md'
const script = 'skills/guide/scripts/check'
const markdown = '---\nname: guide\ndescription: 复核\ndisable-model-invocation: true\n---\n读相邻技能'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'method-'))
  t.after(() => {
    function writable(parent: string) {
      chmodSync(parent, 0o700)
      for (const item of readdirSync(parent, { withFileTypes: true })) {
        if (item.isDirectory()) writable(join(parent, item.name))
      }
    }
    writable(dir)
    rmSync(dir, { recursive: true })
  })
  const store = join(dir, 'pins')
  const root = join(dir, 'source')
  mkdirSync(join(root, 'skills/guide/scripts'), { recursive: true })
  mkdirSync(join(root, 'skills/check'))
  writeFileSync(join(root, entry), markdown)
  writeFileSync(join(root, neighbor), '---\nname: check\ndescription: 校验\n---\nR1')
  writeFileSync(join(root, script), '#!/bin/sh\nprintf check', { mode: 0o755 })
  return { store, input: { kind: 'directory' as const, source: 'local/guide', version: '1', root, entry } }
}

test('只换相邻 Skill 也固定新修订，移走来源后旧分支仍能读原件、直接执行只读脚本', t => {
  const { store, input } = fixture(t)
  const first = pinMethodPackage(store, input)
  writeFileSync(join(input.root, neighbor), '---\nname: check\ndescription: 校验\n---\nR2')
  const next = pinMethodPackage(store, input)
  assert.notEqual(first.revision, next.revision)
  renameSync(input.root, input.root + '-offline')
  const old = openMethodPackage(store, first.revision)
  assert.equal(old.source, 'local/guide')
  assert.equal(old.version, '1')
  assert.equal(old.name, 'guide')
  assert.equal(old.entry, entry)
  assert.equal(old.disableModelInvocation, true)
  assert.ok(old.skills.some(skill => skill.name === 'check' && skill.entry === neighbor))
  assert.equal(readMethodResource(old, entry).toString(), markdown)
  assert.match(readMethodResource(old, neighbor).toString(), /R1$/)
  assert.match(readMethodResource(next, neighbor).toString(), /R2$/)
  for (const path of ['', 'skills', entry, script]) assert.equal(statSync(join(old.root, path)).mode & 0o222, 0)
  assert.equal(execFileSync(join(old.root, script), { cwd: old.root, env: {}, timeout: 2000 }).toString(), 'check')
})

test('重复固定不覆盖原件，来源、版本、入口和脚本执行位各自参与修订', t => {
  const { store, input } = fixture(t)
  const original = pinMethodPackage(store, input)
  const inode = statSync(original.root).ino
  assert.equal(pinMethodPackage(store, input).revision, original.revision)
  assert.equal(statSync(original.root).ino, inode)
  for (const change of [{ source: 'another' }, { version: '2' }, { entry: neighbor }]) {
    assert.notEqual(pinMethodPackage(store, { ...input, ...change }).revision, original.revision)
  }
  chmodSync(join(input.root, script), 0o644)
  const noExec = pinMethodPackage(store, input)
  assert.notEqual(noExec.revision, original.revision)
  assert.equal(statSync(join(noExec.root, script)).mode & 0o111, 0)
  for (const change of [{ source: ' ' }, { version: '' }]) {
    assert.throws(() => pinMethodPackage(store, { ...input, ...change }), /来源|版本/)
  }
})

test('拒绝跳出包根、穿过链接或嵌套存储，不把邻居文件带入快照', t => {
  const { store, input } = fixture(t)
  const pkg = pinMethodPackage(store, input)
  const outside = join(store, 'outside')
  writeFileSync(outside, 'not selected')
  for (const path of ['../../outside', '/skills/guide/SKILL.md', 'skills/../' + entry, '../origin.json']) {
    assert.throws(() => readMethodResource(pkg, path), /路径/)
    assert.throws(() => pinMethodPackage(store, { ...input, entry: path }), /路径/)
  }
  const link = join(input.root, 'link')
  for (const make of [symlinkSync, linkSync]) {
    make(outside, link)
    assert.throws(() => pinMethodPackage(store, input), /link/)
    unlinkSync(link)
  }
  chmodSync(pkg.root, 0o755)
  symlinkSync(store, join(pkg.root, 'alias'))
  assert.throws(() => readMethodResource(pkg, 'alias/outside'), /路径|链接|目录/)
  assert.throws(() => pinMethodPackage(join(input.root, 'storage'), input), /重叠/)
  assert.throws(() => openMethodPackage(store, '../' + pkg.revision), /修订/)
})

test('同名入口报告两个来源路径，不静默选择先发现的一个', t => {
  const { store, input } = fixture(t)
  writeFileSync(join(input.root, neighbor), markdown)
  assert.throws(() => pinMethodPackage(store, input), error => {
    assert.match(String(error), /同名.*guide/)
    assert.ok(String(error).includes(entry))
    assert.ok(String(error).includes(neighbor))
    return true
  })
})

test('快照被解锁、改写或移走时拒绝读成旧版，不能用来源补齐', t => {
  const { store, input } = fixture(t)
  const pkg = pinMethodPackage(store, input)
  const file = join(pkg.root, neighbor)
  chmodSync(file, 0o644)
  assert.throws(() => openMethodPackage(store, pkg.revision), /只读/)
  writeFileSync(file, 'different')
  chmodSync(file, 0o444)
  assert.throws(() => readMethodResource(pkg, neighbor), /修订/)
  assert.throws(() => openMethodPackage(store, pkg.revision), /修订/)
  assert.throws(() => pinMethodPackage(store, input), /修订/)
  renameSync(join(store, pkg.revision), join(store, 'unavailable'))
  assert.throws(() => openMethodPackage(store, pkg.revision), new RegExp(pkg.revision))
})

test('显式单文件保留 Markdown 和手动调用声明，不声称提供相邻资源', t => {
  const { store } = fixture(t)
  const content = markdown.replace('读相邻技能', '只做单步检查')
  const single = pinMethodPackage(store, { kind: 'single', source: '工作台', version: 'v2', markdown: content })
  const pkg = openMethodPackage(store, single.revision)
  assert.equal(pkg.kind, 'single')
  assert.equal(pkg.name, 'guide')
  assert.equal(pkg.disableModelInvocation, true)
  assert.deepEqual(readdirSync(pkg.root), ['SKILL.md'])
  assert.equal(readMethodResource(pkg, pkg.entry).toString(), content)
  assert.throws(() => readMethodResource(pkg, 'worker.md'), /worker.md/)
})

const watch = 'skills/guide/playbooks/watch.md'
const review = 'skills/guide/playbooks/review.md'
const worker = 'skills/guide/worker.md'

test('只对所选手册报告缺失的工作者、预置依赖、子进程临时目录和实际角色模型', t => {
  const { store, input } = fixture(t)
  mkdirSync(join(input.root, 'skills/guide/playbooks'))
  for (const path of [watch, review]) writeFileSync(join(input.root, path), '检查结果')
  const requirements = {
    [watch]: {
      worker, files: ['skills/guide/scripts/bun.lock'], executables: [script],
      dependencies: { Bun: '1.3.5', '子进程临时目录': '已核实', commander: '14.0.0' },
      roles: { reviewer: 'local-b' },
    },
    [review]: { files: [neighbor] },
  }
  const pin = pinMethodPackage(store, { ...input, requirements })
  const pkg = openMethodPackage(store, pin.revision)
  const missing = methodBlockers(pkg, watch, { dependencies: { commander: '13' }, roles: { reviewer: 'local-a' } })
  for (const name of [worker, 'bun.lock', 'Bun', '1.3.5', '子进程临时目录', 'commander', '14.0.0', 'reviewer', 'local-b', 'local-a']) {
    assert.ok(missing.some(message => message.includes(name)), name)
  }
  assert.ok(missing.every(message => message.includes(watch)))
  assert.deepEqual(methodBlockers(pkg, review, {}), [])
  assert.ok(methodBlockers(pkg, watch, {}).some(message => message.includes('reviewer')))
})

test('现有脚本失去执行位会挡住手册，切换依赖和角色映射不能改掉旧安排', t => {
  const { store, input } = fixture(t)
  mkdirSync(join(input.root, 'skills/guide/playbooks'))
  writeFileSync(join(input.root, watch), '核对')
  writeFileSync(join(input.root, worker), '先读约定')
  const expected = { roles: { reviewer: 'local-a' }, dependencies: { Bun: '1.3.5' } }
  const needs = { worker, executables: [script], ...structuredClone(expected) }
  const options = { ...input, requirements: { [watch]: needs } }
  chmodSync(join(input.root, script), 0o644)
  const blocked = pinMethodPackage(store, options)
  assert.ok(methodBlockers(blocked, watch, expected).some(message => message.includes(script) && message.includes('执行')))
  chmodSync(join(input.root, script), 0o755)
  const first = pinMethodPackage(store, options)
  needs.roles.reviewer = 'local-b'
  const second = pinMethodPackage(store, options)
  assert.notEqual(first.revision, second.revision)
  needs.dependencies.Bun = '1.3.6'
  const third = pinMethodPackage(store, options)
  assert.notEqual(second.revision, third.revision)
  assert.deepEqual(methodBlockers(first, watch, expected), [])
  assert.deepEqual(methodBlockers(openMethodPackage(store, first.revision), watch, expected), [])
  assert.ok(methodBlockers(third, watch, expected).some(message => message.includes('1.3.6')))
})

test('不收越界的手册声明、空角色或额外配置，未知手册不能报就绪', t => {
  const { store, input } = fixture(t)
  function reject(requirements: MethodSource['requirements']) {
    assert.throws(() => pinMethodPackage(store, { ...input, requirements }), /手册|路径/)
  }
  reject({ '../watch.md': {} })
  reject({ [watch]: { worker: '../worker.md' } })
  reject({ [watch]: { roles: { reviewer: ' ' } } })
  const extra = { files: [], settings: {} }
  reject({ [watch]: extra })
  const pkg = pinMethodPackage(store, input)
  assert.ok(methodBlockers(pkg, entry, {}).some(message => message.includes(entry)))
  assert.ok(methodBlockers(pkg, watch, {}).some(message => message.includes(watch)))
})

test('不能在已固定对象上热换路径或角色要求，同一映射换键顺序仍是同一修订', t => {
  const { store, input } = fixture(t)
  const roles = { lead: 'a', reviewer: 'b' }
  const pkg = pinMethodPackage(store, { ...input, requirements: { [entry]: { roles } } })
  const same = pinMethodPackage(store, { ...input, requirements: { [entry]: { roles: { reviewer: 'b', lead: 'a' } } } })
  assert.equal(same.revision, pkg.revision)
  const reopened = openMethodPackage(store, pkg.revision)
  for (const selected of [pkg, reopened]) {
    assert.equal(Reflect.set(selected, 'root', input.root), false)
    assert.equal(Reflect.set(selected.requirements![entry].roles!, 'lead', 'b'), false)
    assert.deepEqual(methodBlockers(selected, entry, { roles }), [])
  }
})

test('独立进程只读旧修订，不靠当前来源、其他修订或进程缓存', t => {
  const { store, input } = fixture(t)
  const lock = 'skills/guide/scripts/bun.lock'
  writeFileSync(join(input.root, worker), '先读 R1')
  writeFileSync(join(input.root, lock), Buffer.from([0, 255, 1]))
  const first = pinMethodPackage(store, input)
  const isolated = store + '-old'
  renameSync(store, isolated)
  writeFileSync(join(input.root, worker), '后读 R2')
  const next = pinMethodPackage(store, input)
  const cwd = dirname(import.meta.dirname)
  const allowed = ['package.json', 'node_modules', 'src/method-package.ts'].map(path => join(cwd, path))
  const result = execFileSync(process.execPath, [
    '--permission', ...allowed.map(path => '--allow-fs-read=' + path),
    '--allow-fs-read=' + realpathSync(isolated), '--input-type=module', '-e', `
      import assert from 'node:assert/strict'
      import { readFileSync, writeFileSync } from 'node:fs'
      import { join } from 'node:path'
      import { openMethodPackage, readMethodResource } from './src/method-package.ts'
      const [, store, revision, worker, lock, source, next] = process.argv
      const old = openMethodPackage(store, revision)
      assert.throws(() => readFileSync(join(source, worker)), { code: 'ERR_ACCESS_DENIED' })
      assert.throws(() => readFileSync(join(next, worker)), { code: 'ERR_ACCESS_DENIED' })
      assert.throws(() => writeFileSync(join(old.root, worker), 'change'), { code: 'ERR_ACCESS_DENIED' })
      process.stdout.write(readMethodResource(old, worker))
      process.stdout.write(readMethodResource(old, lock))
    `, realpathSync(isolated), first.revision, worker, lock, realpathSync(input.root), next.root,
  ], { cwd, env: { HOME: isolated }, timeout: 8000 })
  assert.deepEqual(result, Buffer.concat([Buffer.from('先读 R1'), Buffer.from([0, 255, 1])]))
})

test('拒绝带有本机 Pi 配置的来源，不删掉私有文件后冒充完整包', t => {
  const { store, input } = fixture(t)
  for (const name of ['settings.json', 'auth.json', 'models.json', '.env', '.npmrc']) {
    const path = join(input.root, 'skills/guide', name)
    writeFileSync(path, 'synthetic')
    assert.throws(() => pinMethodPackage(store, input), error => String(error).includes(name))
    unlinkSync(path)
  }
  const original = pinMethodPackage(store, input)
  assert.equal(readMethodResource(original, entry).toString(), markdown)
})
