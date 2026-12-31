import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { check } from '../scripts/check-artifact-view.ts'

const target = { sectionId: 'a', blockId: 'body' }
const draft = { formatVersion: 1, title: 'Preview', assets: [], sections: [
  { id: 'a', title: 'A', blocks: [{ id: 'body', kind: 'text', text: '{"label":"ok"}' }, { id: 'other', kind: 'text', text: 'hidden' }] },
  { id: 'b', title: 'B', blocks: [{ id: 'code', kind: 'code', text: 'throw Error()' }] },
], projections: [{ schema: 'sample', schemaVersion: 1, anchors: [target], dataRef: target }] }
const source = `let tree
export function mount(c) {
  if (typeof window !== 'undefined' || typeof process !== 'undefined' || typeof fetch !== 'undefined') throw Error()
  if (c.sections.length !== 1 || c.sections[0].blocks.length !== 1 || c.projection.label !== 'ok') throw Error()
  tree = { kind: 'text', key: 'title', text: c.projection.label }
  return { tree }
}
export function update(e) { if (e.type !== 'resize') throw Error(); return { tree } }
export function dispose() {}`

async function fixture() {
  const scratch = join(process.cwd(), '.scratch')
  await mkdir(scratch, { recursive: true })
  const root = await mkdtemp(join(scratch, 'preview-test-'))
  const folder = join(root, 'artifact-views', 'demo')
  await mkdir(folder, { recursive: true })
  await writeFile(join(root, 'draft.json'), JSON.stringify(draft))
  async function install(code = source, apiMajor = 1) {
    const pin = { id: 'demo', version: '1.0.0', digest: createHash('sha256').update(code).digest('hex') }
    await writeFile(join(root, 'artifact-views/index.json'), JSON.stringify({ views: [pin] }))
    await writeFile(join(folder, 'manifest.json'), JSON.stringify({ ...pin, name: 'Demo', apiMajor, requiredFeatures: [],
      accepts: [{ schema: 'sample', min: 1, max: 1 }], entry: 'main.js' }))
    await writeFile(join(folder, 'main.js'), code)
  }
  await install()
  function run(status: number, ...args: string[]) {
    const env = status === 3 ? { ...process.env, CHROME: join(root, 'missing-browser') } : process.env
    const result = spawnSync(process.execPath, ['scripts/check-artifact-view.ts', root, ...args], { encoding: 'utf8', timeout: 35000, env })
    assert.equal(result.status, status, result.stdout + result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.ok, status === 0)
    assert.ok(report.compatibilityMs >= 0)
    return report
  }
  return { root, folder, install, run }
}

test('offline command loads the pinned module only in the sandbox and renders each viewport', async t => {
  const { run, root, install } = await fixture()
  t.after(() => rm(root, { recursive: true }))
  const result = run(0, join(root, 'draft.json'))
  assert.deepEqual(result.coverage, [{ id: 'demo', projection: 0, path: 'artifact-views/demo/main.js', anchors: [target] }])
  assert.deepEqual(result.previews.map((p: { width: number }) => p.width), [390, 1440, 320, 1360])
  assert.ok(result.previewMs > 0)
  await install(source.replace("if (e.type !== 'resize') throw Error()", "if (e.width < 500) return {tree:{kind:'html'}}"))
  const bad = run(1, 'draft.json', 'demo')
  assert.deepEqual(bad.previews.map((p: { error?: string }) => p.error), ['tree', undefined, 'tree', undefined])
  await install(source.replace('return { tree }', 'return { tree, selection: c.anchors[0] }'))
  assert.equal(run(1, 'draft.json').previews[0].error, 'selection')
  await install(source.replace('return { tree }', 'while (true) {}'))
  assert.equal(run(1, 'draft.json').previews[0].error, 'timeout')
})

test('ambiguous matches require an explicit choice; never mount the other module', async t => {
  const { root, run } = await fixture()
  t.after(() => rm(root, { recursive: true }))
  const code = source.replace('return { tree }', 'throw Error()')
  const pin = { id: 'other', version: '1.0.0', digest: createHash('sha256').update(code).digest('hex') }
  const dir = join(root, 'artifact-views/other')
  await mkdir(dir)
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({ ...pin, name: 'Other', apiMajor: 1, requiredFeatures: [],
    accepts: [{ schema: 'sample', min: 1, max: 1 }], entry: 'main.js' }))
  await writeFile(join(dir, 'main.js'), code)
  const demo = { id: 'demo', version: '1.0.0', digest: createHash('sha256').update(source).digest('hex') }
  await writeFile(join(root, 'artifact-views/index.json'), JSON.stringify({ views: [pin, demo] }))
  assert.equal(run(1, 'draft.json').matches[0].selected, null)
  assert.equal(run(0, './draft.json', 'demo').coverage[0].id, 'demo')
  assert.equal(run(3, 'draft.json', 'demo').stage, 'preview')
})

test('invalid, incompatible, ignored or linked inputs never start the browser', async t => {
  const { root, folder, install, run } = await fixture()
  t.after(() => rm(root, { recursive: true }))
  run(2)
  assert.equal(run(1, 'draft.json', 'absent').previewMs, null)
  await install(source, 2)
  assert.deepEqual(run(1, 'draft.json').matches[0].ids, [])
  await install(source.replace('export function update', 'function update'))
  assert.match(run(1, 'draft.json').error, /export update/)
  await install()
  await writeFile(join(folder, 'main.js'), source + ' ')
  assert.match(run(1, 'draft.json').error, /digest/)
  await install()
  await writeFile(join(root, 'bad.json'), JSON.stringify({ ...draft, formatVersion: 2 }))
  assert.match(run(1, 'bad.json').error, /formatVersion/)
  await symlink('draft.json', join(root, 'link.json'))
  run(1, 'link.json')
  run(1, '../package.json')
  await writeFile(join(root, 'auth.json'), JSON.stringify(draft))
  run(1, 'auth.json')
  await mkdir(join(root, 'secret.key'))
  await writeFile(join(root, 'secret.key/draft.json'), JSON.stringify(draft))
  assert.equal(run(1, 'secret.key/draft.json').previewMs, null)
  await writeFile(join(root, '.gitignore'), 'artifact-views/demo/main.js\n')
  assert.equal(run(1, 'draft.json').previewMs, null)
})

if (process.env.AR19_B3 === '1') test('B3: fresh CLI and repeated compatibility check', async t => {
  const { root, run } = await fixture()
  t.after(() => rm(root, { recursive: true }))
  await check(root, 'draft.json')
  for (let round = 1; round <= 5; round++) {
    for (let i = 0; i < 20; i++) {
      const start = performance.now()
      const result = run(0, 'draft.json')
      const total = performance.now() - start
      assert.equal(result.previews.length, 4)
      assert.deepEqual(result.coverage[0].anchors, [target])
      const before = performance.now()
      const warm = await check(root, 'draft.json')
      const warmMs = performance.now() - before
      assert.deepEqual(warm.report.coverage, result.coverage)
      console.log('B3', round, i, result.compatibilityMs, warmMs, result.previewMs, total)
    }
  }
})
