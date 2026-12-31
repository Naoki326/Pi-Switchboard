import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { check } from '../scripts/check-artifact-view.ts'
import { png } from './artifact-fixture.ts'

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

test('partial compatibility reports every projection and fails even after a good preview', async t => {
  const { root, run } = await fixture()
  t.after(() => rm(root, { recursive: true }))
  const projections = [draft.projections[0], { ...draft.projections[0], schemaVersion: 2 }]
  await writeFile(join(root, 'mixed.json'), JSON.stringify({ ...draft, projections }))
  for (const args of [[], ['demo']]) {
    const result = run(1, 'mixed.json', ...args)
    assert.equal(result.matches.length, 2)
    assert.equal(result.matches[0].issue, undefined)
    assert.equal(result.matches[1].schemaVersion, 2)
    assert.match(result.matches[1].issue, /accepts/)
    assert.deepEqual(result.matches[1].anchors, [target])
    assert.deepEqual(result.previews.map((p: { projection: number }) => p.projection), [0, 0, 0, 0])
    assert.deepEqual(result.previews.map((p: { error?: string }) => p.error), [undefined, undefined, undefined, undefined])
  }
})

function asset(id: string, mediaType: string, bytes: Buffer) {
  return { id, mediaType, byteLength: bytes.length, digest: createHash('sha256').update(bytes).digest('hex'),
    relation: 'attachment', caption: id }
}

test('offline host decodes an image-only tree using an asset JSON projection', async t => {
  const { root, run, install } = await fixture()
  t.after(() => rm(root, { recursive: true }))
  const pixel = Buffer.from(png.split(',')[1], 'base64')
  const data = Buffer.from('{"label":"ok","image":"pixel"}')
  const assets = [asset('data', 'application/json', data), asset('pixel', 'image/png', pixel)]
  const projections = [{ ...draft.projections[0], dataRef: { assetId: 'data' } }]
  const paths = { data: 'private-input.json', pixel: '.scratch/image.png' }
  await mkdir(join(root, '.scratch'))
  await writeFile(join(root, '.gitignore'), '.scratch/\n')
  await writeFile(join(root, paths.pixel), pixel)
  await writeFile(join(root, paths.data), data)
  const file = join(root, '.scratch/sample.json')
  await writeFile(file, JSON.stringify({ draft: { ...draft, assets, projections }, paths }))
  await install(source.replace("kind: 'text', key: 'title', text: c.projection.label",
    "kind: 'image', key: 'image', assetId: c.projection.image, alt: 'test'"))
  const result = run(0, file)
  assert.deepEqual(result.previews.map((p: { decodedImages: number }) => p.decodedImages), [1, 1, 1, 1])
  assert.doesNotMatch(JSON.stringify(result), /private-input|image\.png|base64/)
  await writeFile(join(root, paths.data), Buffer.from('{"label":"no","image":"pixel"}'))
  assert.equal(run(1, file).previewMs, null)
  const invalid = Buffer.from('{bad json}')
  await writeFile(join(root, paths.data), invalid)
  assets[0] = asset('data', 'application/json', invalid)
  await writeFile(file, JSON.stringify({ draft: { ...draft, assets, projections }, paths }))
  assert.equal(run(1, file).previewMs, null)
  await writeFile(join(root, paths.data), data)
  assets[0] = asset('data', 'application/json', data)
  pixel[32] ^= 1
  await writeFile(join(root, paths.pixel), pixel)
  assets[1] = asset('pixel', 'image/png', pixel)
  await writeFile(file, JSON.stringify({ draft: { ...draft, assets, projections }, paths }))
  assert.equal(run(1, file).previewMs, null)
})

test('asset mappings must name exactly the declared regular files inside the copy', async t => {
  const { root, run } = await fixture()
  t.after(() => rm(root, { recursive: true }))
  const bytes = Buffer.from('{"label":"ok"}')
  const assets = [asset('data', 'application/json', bytes)]
  for (const name of ['data.json', 'auth.json', 'ignored.json', 'original.json']) await writeFile(join(root, name), bytes)
  await writeFile(join(root, '.gitignore'), 'ignored.json\n')
  await symlink('data.json', join(root, 'link.json'))
  await link(join(root, 'original.json'), join(root, 'hard.json'))
  const projections = [draft.projections[0], { ...draft.projections[0], dataRef: { assetId: 'data' } }]
  const sample = { ...draft, assets, projections }
  await writeFile(join(root, 'case.json'), JSON.stringify({ draft: sample, paths: { data: 'data.json' } }))
  const result = run(0, 'case.json')
  assert.deepEqual(result.previews.map((p: { projection: number }) => p.projection), [0, 0, 0, 0, 1, 1, 1, 1])
  for (const paths of [{}, { data: 'data.json', extra: 'data.json' }, ...[
    'link.json', 'hard.json', 'ignored.json', 'auth.json', 'artifact-views', '../data.json', join(root, 'data.json'),
  ].map(data => ({ data }))]) {
    await writeFile(join(root, 'case.json'), JSON.stringify({ draft: sample, paths }))
    assert.equal(run(1, 'case.json').previewMs, null)
  }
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
  const explicit = run(0, './draft.json', 'demo')
  assert.equal(explicit.coverage[0].id, 'demo')
  assert.equal(explicit.matches[0].selected, 'demo')
  assert.equal(explicit.matches[0].issue, undefined)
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
