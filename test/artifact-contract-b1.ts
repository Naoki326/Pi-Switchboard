import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { cpus, loadavg, platform, arch } from 'node:os'
import { readArtifact } from '../web/artifact.ts'
import { parseArtifact } from '../src/artifacts/contract.ts'
import { legacyArtifact } from '../src/artifacts/legacy.ts'

const legacyPath = process.env.ARTIFACT_LEGACY_B1

const sections = Array.from({ length: 1000 }, (_, i) => {
  const title = `part-${i}`
  const heading = `# ${title}\n`
  const paragraph = heading + '正文'.repeat(170) + '\n\n'
  const size = Math.floor(2 ** 20 / 1000) + Number(i < 2 ** 20 % 1000)
  const text = paragraph.replace('\n\n', 'x'.repeat(size - Buffer.byteLength(paragraph)) + '\n\n')
  return { id: title, title, blocks: [{ id: 'body', kind: 'markdown', text }] }
})
const text = sections.map(s => s.blocks[0].text).join('')
const wire = Buffer.from(text)
assert.equal(wire.length, 1024 * 1024)
const manifest = Buffer.from(JSON.stringify({ formatVersion: 1, title: 'B1', sections, assets: [],
  map: { name: 'B1', children: Array.from({ length: 1999 }, (_, i) => ({ name: `${i}`, target: { sectionId: sections[i % 1000].id } })) }
}))
const expected = sections.map((s, i) => [s.title, 3 * i + 1])

async function measure(side: 'base' | 'draft') {
  const input = side === 'base' || legacyPath ? wire : manifest
  const start = performance.now()
  const source = input.toString('utf8')
  const legacy = side === 'base' ? readArtifact(source) : undefined
  const draft = side === 'base' ? undefined : legacyPath
    ? legacyArtifact('b1', source, 'B1', hash('sha256', input))
    : parseArtifact(JSON.parse(source))
  const parsed = performance.now()
  const output = draft ? draft.sections.map(s => s.blocks.map(b => 'text' in b ? b.text : '').join('')).join('') : source
  const blob = new Blob([output], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const bytes = Buffer.from(await blob.arrayBuffer())
  URL.revokeObjectURL(url)
  const end = performance.now()
  assert.ok(bytes.equals(wire))
  if (draft) {
    if (!legacyPath) assert.equal(draft.map?.children.length, 1999)
    let line = 1
    assert.deepEqual(draft.sections.map(s => {
      const block = s.blocks[0]
      assert.ok('text' in block)
      const start = line
      line += block.text.split('\n').length - 1
      if (legacyPath) {
        assert.equal(s.source?.startLine, start)
        assert.equal(s.source?.endLine, line - 1)
      }
      return [s.title, start]
    }), expected)
  } else {
    assert.ok(legacy?.kind === 'markdown')
    assert.deepEqual(legacy.headings.map(h => [h.title, h.line]), expected)
  }
  return { parse: parsed - start, total: end - start }
}

async function pair(reverse: boolean) {
  if (reverse) return { draft: await measure('draft'), base: await measure('base') }
  return { base: await measure('base'), draft: await measure('draft') }
}

if (process.argv[2] === 'cold') console.log(JSON.stringify(legacyPath
  ? await measure(process.argv[3] === 'base' ? 'base' : 'draft')
  : await pair(process.argv[3] === 'BA')))
if (process.argv[2] === 'profile') for (let i = 0; i < 30; i++) await measure('draft')

export async function benchmark(path: string) {
  const meta = { node: process.version, platform: platform(), arch: arch(), cpu: cpus()[0].model, cores: cpus().length,
    load: loadavg(), text: hash('sha256', wire), ...(legacyPath ? { operation: 'legacyArtifact', bytes: wire.length } :
      { draft: hash('sha256', manifest), manifestBytes: manifest.length }) }
  const runs: { mode: string; round: number; stats: { base: number; draft: number; decode: number }; samples: Awaited<ReturnType<typeof pair>>[] }[] = []
  for (const mode of ['cold', 'warm']) {
    if (mode === 'warm') await pair(false)
    for (let round = 0; round < 5; round++) {
      const samples: Awaited<ReturnType<typeof pair>>[] = []
      for (let i = 0; i < 20; i++) {
        const reverse = round % 2 === 1
        if (mode === 'warm') samples.push(await pair(reverse))
        else {
          const cold = (side: string) => {
            const child = spawnSync(process.execPath, [import.meta.filename, 'cold', side], { timeout: 10000, encoding: 'utf8' })
            assert.equal(child.status, 0, child.stderr)
            return JSON.parse(child.stdout)
          }
          if (!legacyPath) samples.push(cold(reverse ? 'BA' : 'AB'))
          else if (reverse) samples.push({ draft: cold('draft'), base: cold('base') })
          else samples.push({ base: cold('base'), draft: cold('draft') })
        }
      }
      function p95(side: 'base' | 'draft', key: 'parse' | 'total') {
        return samples.map(s => s[side][key]).sort((a, b) => a - b)[18]
      }
      const stats = { base: p95('base', 'total'), draft: p95('draft', 'total'), decode: p95('draft', 'parse') }
      console.log(mode, round + 1, stats)
      runs.push({ mode, round: round + 1, stats, samples })
    }
  }
  writeFileSync(path, JSON.stringify({ meta, failures: 0, retries: 0, runs }, null, 2) + '\n')
  for (const mode of ['cold', 'warm']) {
    function median(key: 'base' | 'draft' | 'decode') {
      return runs.filter(r => r.mode === mode).map(r => r.stats[key]).sort((a, b) => a - b)[2]
    }
    assert.ok(median('decode') <= (legacyPath ? 150 : 80))
    if (legacyPath) assert.ok(median('draft') <= 150)
    assert.ok(median('draft') <= Math.max(median('base') * 1.15, median('base') + 30))
  }
}

if (import.meta.main && legacyPath && !process.argv[2]) await benchmark(legacyPath)
