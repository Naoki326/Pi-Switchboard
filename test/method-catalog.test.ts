import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { listMethods, registerMethods, restoreMethod, selectMethod, type MethodChoice } from '../src/method-catalog.ts'
import { readMethodResource } from '../src/method-package.ts'
import { temporaryRoot } from './fixture.ts'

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
