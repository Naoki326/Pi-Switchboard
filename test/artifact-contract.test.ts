import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { ArtifactError, parseArtifact, readArtifactDraft, type ArtifactDraft } from '../src/artifacts/contract.ts'

const body = '  甲👩🏽‍💻\r\ne\u0301\n末段  '
const digest = hash('sha256', body)
const asset = { id: '原件', mediaType: 'text/plain', byteLength: Buffer.byteLength(body), digest, caption: '本版原件', relation: 'work' } as const
const section = { id: '首段', title: '标题', blocks: [{ id: 'b', kind: 'text' as const, text: body }] }
const minimal = { formatVersion: 1 as const, title: '作品', sections: [section], assets: [] }
const target = { sectionId: '首段', blockId: 'b' }
const projection = { schema: 'example.1', schemaVersion: 1, anchors: [target], dataRef: target }
const summary = (t: unknown) => ({ summary: [{ text: '原文', target: t }] })
const range = { kind: 'text', startLine: 2, endLine: 3 } as const
const golden: ArtifactDraft = {
  ...minimal, assets: [asset], sections: [section, {
    id: 'more', parentId: '首段', order: 1, title: '附录', source: { id: 'source', digest, startLine: 1, endLine: 3 },
    blocks: [
      { id: 'a', kind: 'file', name: '原稿.txt', assetId: asset.id },
      { id: 'b', kind: 'code', language: 'ts', text: 'x\ny' },
      { id: 'c', kind: 'media', name: '样本', assetId: asset.id },
      { id: 'd', kind: 'diagram', text: '甲 → 乙' },
      { id: 'e', kind: 'table', text: 'A\tB\n1\t2' },
      { id: 'f', kind: 'markdown', text: '# 标题' },
    ],
  }],
  summary: [
    { text: '原文', target: { ...target, range } },
    { text: '代码', target: { sectionId: 'more', blockId: 'b', range: { kind: 'code', startLine: 1, endLine: 2 } } },
    { text: '文件', target: { sectionId: 'more', blockId: 'a', range: { kind: 'asset', assetId: asset.id } } },
  ],
  map: { name: '根', children: [{ name: '分支', ref: '原节点', id: 'node', target, children: [] }] },
  projections: [projection, { ...projection, dataRef: { assetId: asset.id }, preferredView: 'example' }],
  basis: [{ assetId: asset.id }, { runId: 'older', digest }],
}

function rejects(patch: object, path: string, code: ArtifactError['code'] = 'shape') {
  assert.throws(() => parseArtifact({ ...minimal, ...patch }), (e: unknown) =>
    e instanceof ArtifactError && e.code === code && e.path === path && e.message.includes(path), path)
}

test('最小稿只需正文；规范化不改原字节，删投影后块、来源和资源仍在', () => {
  assert.deepEqual(parseArtifact(minimal), minimal)
  const input = { ...golden, assets: [{ ...asset, mediaType: 'Text/Plain' }], map: { name: '根' } }
  const draft = parseArtifact(input)
  assert.deepEqual(draft.map, { name: '根', children: [] })
  assert.deepEqual(draft.assets, [asset])
  assert.notEqual(draft.sections, input.sections)
  assert.deepEqual(parseArtifact(JSON.parse(JSON.stringify(golden))), golden)
  const { projections, ...plain } = golden
  assert.deepEqual(parseArtifact(plain), plain)
})

test('拒绝冒充宿主的字段、重复标识、错误版本、空正文和不完整来源', () => {
  rejects({ runId: 'foreign' }, '$.runId')
  rejects({ formatVersion: 2 }, '$.formatVersion', 'version')
  rejects({ sections: [section, section] }, '$.sections[1].id', 'duplicate')
  rejects({ sections: [{ ...section, blocks: [...section.blocks, ...section.blocks] }] }, '$.sections[0].blocks[1].id', 'duplicate')
  rejects({ assets: [asset, asset] }, '$.assets[1].id', 'duplicate')
  rejects({ sections: [], projections: [projection] }, '$.sections')
  rejects({ sections: [{ ...section, blocks: [] }] }, '$.sections[0].blocks')
  for (const text of [' ', '\ud800', null]) rejects({ sections: [{ ...section, blocks: [{ ...section.blocks[0], text }] }] }, '$.sections[0].blocks[0].text')
  rejects({ sections: [{ ...section, source: { id: 'x' } }] }, '$.sections[0].source.digest')
  rejects({ basis: [{ runId: 'old' }] }, '$.basis[0].digest')
  rejects({ basis: [{ assetId: 'old' }] }, '$.basis[0].assetId', 'reference')
})

test('摘要、导图、投影只指向本稿，检查块类型和闭区间', () => {
  rejects({ summary: {} }, '$.summary')
  rejects(summary({ ...target, runId: 'old' }), '$.summary[0].target.runId')
  rejects(summary({ ...target, blockId: 'other' }), '$.summary[0].target.blockId', 'reference')
  rejects(summary({ ...target, range: { ...range, startLine: 0 } }), '$.summary[0].target.range.startLine')
  for (const endLine of [1, 4]) rejects(summary({ ...target, range: { ...range, endLine } }), '$.summary[0].target.range.endLine', 'range')
  rejects(summary({ ...target, range: { ...range, kind: 'code' } }), '$.summary[0].target.range.kind', 'range')
  rejects({ map: { name: 'x', target: { sectionId: 'missing' } } }, '$.map.target.sectionId', 'reference')
  rejects({ projections: [{ ...projection, anchors: [] }] }, '$.projections[0].anchors')
  rejects({ projections: [{ ...projection, dataRef: { sectionId: '首段' } }] }, '$.projections[0].dataRef.blockId', 'reference')
  rejects({ projections: [{ ...projection, dataRef: { assetId: 'lost' } }] }, '$.projections[0].dataRef.assetId', 'reference')
  rejects({ projections: [{ ...projection, dataRef: { ...target, runId: 'old' } }] }, '$.projections[0].dataRef.runId')
  rejects({ projections: [{ ...projection, data: '唯一原稿' }] }, '$.projections[0].data')
  rejects({ ...golden, ...summary({ sectionId: 'more', blockId: 'a', range: { kind: 'asset', assetId: 'other' } }) }, '$.summary[0].target.range.assetId', 'reference')
})

test('宽容读取仅略过损坏的线索，保留正确摘要、同级节点、投影和错误路径', () => {
  const good = { text: '有效', target }
  const input = { ...minimal, summary: [null, good, { text: '越界', target: { sectionId: 'lost' } }],
    map: { name: '根', children: [null, { name: '有效', target }] }, projections: [false, projection] }
  const { draft, warnings } = readArtifactDraft(input)
  assert.deepEqual(warnings.map(w => w.path), ['$.summary[0]', '$.summary[2].target.sectionId', '$.map.children[0]', '$.projections[0]'])
  assert.deepEqual(draft.summary, [good])
  assert.deepEqual(draft.map?.children, [{ name: '有效', target, children: [] }])
  assert.deepEqual(draft.projections, [projection])
  assert.deepEqual(parseArtifact(draft), draft)
  assert.deepEqual(readArtifactDraft({ ...minimal, summary: false, map: null, projections: {} }).draft, minimal)
  assert.throws(() => readArtifactDraft({ ...input, sections: [] }), ArtifactError)
  assert.throws(() => readArtifactDraft({ ...input, assets: [{ ...asset, digest: '?' }] }), ArtifactError)
})

test('拒绝循环、过深树和超出 UTF-8 配额的清单', () => {
  rejects({ sections: [{ ...section, parentId: section.id }] }, '$.sections[0].parentId', 'reference')
  let map: object = { name: 'leaf' }
  for (let i = 0; i < 32; i++) map = { name: 'node', children: [map] }
  rejects({ map }, '$.map' + '.children[0]'.repeat(32), 'limit')
  rejects({ title: '文'.repeat(700000) }, '$', 'limit')
})

test('资源只认本版标识、小写 SHA-256 和安全字节数，含配额边界', () => {
  for (const bad of [digest.toUpperCase(), digest.slice(1), digest + 'a', 'g'.repeat(64)])
    rejects({ assets: [{ ...asset, digest: bad }] }, '$.assets[0].digest')
  for (const field of ['runId', 'path', 'url']) rejects({ assets: [{ ...asset, [field]: 'other' }] }, `$.assets[0].${field}`)
  rejects({ assets: [{ ...asset, byteLength: -1 }] }, '$.assets[0].byteLength')
  const byteLength = 32 * 1024 ** 2
  rejects({ assets: [{ ...asset, byteLength: byteLength + 1 }] }, '$.assets[0].byteLength', 'limit')
  const assets = Array.from({ length: 8 }, (_, i) => ({ ...asset, id: `item-${i}`, byteLength }))
  assert.deepEqual(parseArtifact({ ...minimal, assets }).assets, assets)
  rejects({ assets: [...assets, asset] }, '$.assets[8].byteLength', 'limit')
})

if (process.env.ARTIFACT_SAMPLES) test('只读交付及大厅源码逐段编码、解码、移除投影后导出', async () => {
  const samples = JSON.parse(readFileSync(process.env.ARTIFACT_SAMPLES!, 'utf8')) as { taskId: number; cycle: number; id: string; output: string }[]
  const inputs = [
    [5, '6e7ba6662cb3dcbae70886b75610d5bf4f2e50db6b45716862b8f501e311fa22', '85f39c438fbf64bcedef7e030826527be2b147450bf5d0554498fbc7b8cb2f7c'],
    [8, 'eac61d2ff39636e4f8141364dd064331c97b83d3fa69b35a5aa85c5bbc8a316e', '9d2a81e7bc9f68237f1eb65df7b41ce831ae6759a658a5c1b9f57d193a4aaf75'],
    [8, '7b268ead5b3d893107a050eb1ca1c320f372dbfc2cc18342a6eaa4859daa0ef9', 'a899c2740c10261e5d0c2a5c847d6a89dc43caf08d39001e78fa105d80777bef'],
    [0, 'aa3caf94bc5b01df546c2b2039785b0e140feb26', '0ca2093609c6260297af883fcb4a0932040da9db856459fabf818e4d7fe0387b'],
  ] as const
  for (const [task, key, digest] of inputs) {
    const matches = samples.filter(s => s.taskId === task && s.cycle === 0 && hash('sha256', s.id) === key)
    if (task) assert.equal(matches.length, 1)
    const id = task ? matches[0].id : key
    const bytes = task ? Buffer.from(matches[0].output) : execFileSync('git', ['show', `${id}:web/hall-motion.ts`])
    assert.equal(hash('sha256', bytes), digest)
    const lines = bytes.toString('utf8').match(/[^\n]*\n|[^\n]+$/g)!
    const sections = []
    for (let i = 0; i < lines.length; i += 10) {
      const part = lines.slice(i, i + 10)
      sections.push({ id: `part-${i}`, title: `L${i + 1}`, source: { id, digest, startLine: i + 1, endLine: i + part.length },
        blocks: [{ id: 'raw', kind: task ? 'text' : 'code', text: part.join('') }] })
    }
    const ref = { sectionId: 'part-0', blockId: 'raw' }
    const wire = Buffer.from(JSON.stringify({ ...minimal, sections, projections: [{ ...projection, anchors: [ref], dataRef: ref }] }))
    const { projections, ...plain } = parseArtifact(JSON.parse(wire.toString('utf8')))
    assert.equal(projections?.length, 1)
    const exported = parseArtifact(JSON.parse(JSON.stringify(plain))).sections
    assert.equal(exported.length, Math.ceil(lines.length / 10))
    const chunks = exported.map((s, i) => {
      const first = i * 10
      assert.deepEqual(s.source, { id, digest, startLine: first + 1, endLine: Math.min(first + 10, lines.length) })
      const b = s.blocks[0]
      assert.ok('text' in b && b.text === lines.slice(first, first + 10).join(''))
      return b.text
    })
    assert.ok(Buffer.from(await new Blob(chunks).arrayBuffer()).equals(bytes))
    console.log({ task, digest, bytes: bytes.length, sections: exported.length, lines: lines.length })
  }
})

if (process.env.ARTIFACT_B1) test('B1 主干与 v1 解码及原文导出', async () => {
  const { benchmark } = await import('./artifact-contract-b1.ts')
  await benchmark(process.env.ARTIFACT_B1!)
})

if (process.env.ARTIFACT_BROWSER) test('Chromium 和 Node 解析相同正文及定位范围，超限不交给调用方', async t => {
  const { chromium } = await import('playwright-core')
  const { buildSync } = await import('esbuild')
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const bundle = buildSync({ entryPoints: ['src/artifacts/contract.ts'], bundle: true, globalName: 'contract', write: false })
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  const result = await page.evaluate(input => {
    const { parseArtifact } = (window as unknown as { contract: typeof import('../src/artifacts/contract.ts') }).contract
    const draft = parseArtifact(input)
    try { parseArtifact({ ...input, title: '文'.repeat(700000) }) } catch (e) { return { draft, code: (e as ArtifactError).code } }
    throw Error('超限输入未拒绝')
  }, golden)
  assert.deepEqual(result, { draft: parseArtifact(golden), code: 'limit' })
})
