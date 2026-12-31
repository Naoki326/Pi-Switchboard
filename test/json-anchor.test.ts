import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { resolveAnchor } from '../src/artifacts/anchor.ts'
import { parseArtifact } from '../src/artifacts/contract.ts'
import { legacyArtifact } from '../src/artifacts/legacy.ts'
import { readArtifact } from '../web/artifact.ts'
import { seed } from './artifact-fixture.ts'
import { launch } from './fixture.ts'

test('JSON 取原文按容器边界，不靠标签、键名或行号猜选段', async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const update = db.prepare("UPDATE runs SET output=? WHERE id='report'")
  const selected = '{\r\n"重复":-0, "重复":1.00e3, "\\u952e":"对象", "空":{}, "列表":[], "值":[false,null,"数组"]\r\n}'
  const output = `\r\n\n\`\`\`JSON  \r\n\r\n{"同名":${selected},"同名":{"旁支":true}}\r\n\`\`\`\n`
  update.run(output)
  assert.deepEqual(readArtifact(output), { kind: 'json' })
  const { sections } = await app.request('/runs/report/artifact')
  assert.equal(sections[1].source.startLine, 5)
  assert.equal(sections[1].source.endLine, 7)
  assert.equal(sections[4].title, '键')
  const resolve = (sectionId: string, block = true) => resolveAnchor(db, 1, 'report', {
    runId: 'report', sectionId, ...(block && { blockId: `${sectionId}-body` }),
  })
  for (const block of [false, true]) {
    const result = resolve('legacy-report-L5-1', block)
    assert.equal(result.excerpt, selected)
    assert.doesNotMatch(result.index, /旁支|原件/)
    assert.equal(resolve('legacy-report-L7-11', block).excerpt, '{"旁支":true}')
    for (const [i, value] of ['-0', '1.00e3', '"对象"', '{}', '[]', '[false,null,"数组"]', 'false', 'null', '"数组"'].entries()) {
      assert.equal(resolve(`legacy-report-L6-${i + 2}`, block).excerpt, value)
    }
  }
  const anchor = resolve('legacy-report-L5-1').anchor
  const range = { kind: 'text', startLine: 1, endLine: 1 }
  assert.equal(resolveAnchor(db, 1, 'report', { ...anchor, range }).excerpt, selected)
  assert.throws(() => resolveAnchor(db, 1, 'report', { ...anchor, range: { ...range, endLine: 2 } }), /片段/)
  assert.throws(() => resolveAnchor(db, 1, 'report', { ...anchor, blockId: 'legacy-report-L7-11-body' }), /片段/)
  for (const output of ['{}', '[]', '对象', '数组']) {
    update.run(output)
    assert.equal(resolve('legacy-report-L1-0').excerpt, output)
  }
  const long = '["' + '长'.repeat(5000) + '"]'
  update.run(long)
  assert.equal(resolve('legacy-report-L1-0').excerpt, long.slice(0, 4096) + '…（节选）')
})

test('旧 JSON 和原生导图在第 32 层可用，超限只保留原件', () => {
  for (const depth of [32, 33]) {
    const json = '['.repeat(depth - 1) + '0' + ']'.repeat(depth - 1)
    const tree = '{"name":"节点","children":['.repeat(depth) + ']}'.repeat(depth)
    const map = '```mindmap\r\n' + tree + '\r\n```'
    assert.deepEqual(readArtifact(map), { kind: 'map' })
    const draft = parseArtifact(legacyArtifact('report', map, '原报告'))
    assert.equal(!!draft.map, depth === 32)
    assert.equal(draft.sections[0].blocks[0].kind, 'diagram')
    const { sections } = parseArtifact(legacyArtifact('report', json, '原报告'))
    assert.equal(sections.length, depth === 32 ? 33 : 1)
    assert.deepEqual(sections.at(-1)!.blocks[0], { id: sections.at(-1)!.id + '-body', kind: 'code', text: json })
  }
})
