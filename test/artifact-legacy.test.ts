import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { parseArtifact, type Section } from '../src/artifacts/contract.ts'
import { legacyArtifact } from '../src/artifacts/legacy.ts'
import { readArtifact } from '../web/artifact.ts'
import { baseline, sha } from './artifact-baseline.ts'
import { chart, fenced, gallery, team } from './artifact-fixture.ts'

function read(output: string, id = 'r1') {
  return parseArtifact(legacyArtifact(id, output, '旧稿', sha(output)))
}
function body(section: Section) {
  const block = section.blocks[0]
  assert.ok('text' in block)
  return block.text
}

test('独立 Markdown 按原行分段，重复标题、围栏、错列表格和缺图原样保留', () => {
  const output = ['引言', '# 同名', '```md', '# 示例', '```', '## 子项', 'a|b', '-|-', '1|2|3', '# 同名', '![缺图](lost.png)', ''].join('\r\n')
  const { sections, assets } = read(output)
  assert.deepEqual(sections.map(s => [s.title, s.source?.startLine, s.source?.endLine]), [
    ['旧稿', 1, 1], ['同名', 2, 5], ['子项', 6, 9], ['同名', 10, 11],
  ])
  assert.equal(sections[2].parentId, sections[1].id)
  assert.equal(sections[3].parentId, undefined)
  assert.equal(sections.map(body).join(''), output)
  assert.deepEqual(assets, [])
  const local = parseArtifact(legacyArtifact('r1', output, '旧稿'))
  for (const [i, section] of local.sections.entries()) {
    assert.equal(section.source, undefined)
    assert.equal(section.id, sections[i].id)
    assert.ok(section.id.includes(`L${sections[i].source!.startLine}-`))
  }
  assert.equal(read('\n\n# 标题\n内容').sections[0].source?.startLine, 3)
})

test('JSON 按字段与数组索引保留父级和原值，不补缺项或舍入数字', () => {
  const json = '{\n"a": [{"x":9007199254740993,"x":null},\n {"b":false}], "":[], "空":"", "值":"a\\\"b"\n}'
  for (const output of [json, '\n```json\n' + json + '\n```\n']) {
    const sections = read(output).sections
    assert.deepEqual(sections.map(s => s.title), ['旧稿', 'a', '[0]', 'x', 'x', '[1]', 'b', '""', '空', '值', '原件'])
    assert.deepEqual(sections.map(body), ['对象', '数组', '对象', '9007199254740993', 'null', '对象', 'false', '数组', '""', '"a\\\"b"', output])
    assert.deepEqual(sections.map(s => sections.findIndex(p => p.id === s.parentId)), [-1, 0, 1, 2, 2, 1, 5, 0, 0, 0, -1])
    const first = output === json ? 1 : 3
    assert.equal(sections[1].source?.startLine, first + 1)
    assert.equal(sections[1].source?.endLine, first + 2)
    assert.equal(sections[0].source?.endLine, first + 3)
  }
  const deep = '['.repeat(40) + '0' + ']'.repeat(40)
  assert.equal(body(read(deep).sections[0]), deep)
})

test('旧提案、独立图示和原生树保留原件，损坏围栏不生成导图', () => {
  for (const visual of [chart, gallery]) {
    const output = fenced(visual)
    const [section] = read(output).sections
    assert.equal(section.blocks[0].kind, 'diagram')
    assert.equal(body(section), output)
  }
  const proposal = read(fenced(team, 'json'))
  assert.equal(proposal.sections[0].title, '组队提案')
  assert.deepEqual(proposal.sections.filter(s => s.title === 'firstAssignment').map(s => JSON.parse(body(s))), team.members.map(m => m.firstAssignment))
  const map = { name: '根', id: 'root', children: [{ name: '叶', id: 'leaf', ref: ['root'], note: '原注' }] }
  for (const output of [JSON.stringify(map), fenced(map, 'mindmap')]) {
    const draft = read(output)
    assert.deepEqual(draft.map?.children, [{ name: '叶', id: 'leaf', ref: 'root', children: [] }])
    assert.equal(body(draft.sections[0]), output)
  }
  assert.equal(read('```mindmap\n{\n```').map, undefined)
})

test('空白没有正文；同树不同执行的笔记不共享定位，也不生成验收事实', () => {
  assert.equal(legacyArtifact('r1', ' \r\n', ''), undefined)
  const [a] = read('执行失败，未交付。').sections
  const [b] = read('尚未完成。', 'r2').sections
  assert.notEqual(a.id, b.id)
  assert.notEqual(a.blocks[0].id, b.blocks[0].id)
  assert.equal(body(a), '执行失败，未交付。')
  assert.equal(body(b), '尚未完成。')
  assert.equal(read('<script>no()</script>').sections[0].blocks[0].kind, 'text')
})

if (process.env.ARTIFACT_BROWSER) test('Chromium 从报告 API 取得原文，Web Crypto 与服务端生成相同定位', async t => {
  const { buildSync } = await import('esbuild')
  const { chromium } = await import('playwright-core')
  const app = await baseline()
  t.after(app.close)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.goto(app.url + '/#desk')
  const bundle = buildSync({ entryPoints: ['src/artifacts/legacy.ts'], bundle: true, globalName: 'legacy', write: false })
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  for (const { id, output } of app.rows) {
    const result = await page.evaluate(async id => {
      const { output } = await (await fetch(`/api/runs/${id}/report`)).json()
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(output))
      const digest = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('')
      const { legacyArtifact } = (window as unknown as { legacy: typeof import('../src/artifacts/legacy.ts') }).legacy
      return legacyArtifact(id, output, '旧稿', digest)
    }, id)
    assert.equal(sha(JSON.stringify(parseArtifact(result))), sha(JSON.stringify(read(output, id))))
  }
})

if (process.env.ARTIFACT_SAMPLES) test('四份交付按原行和字段回查，隔离库执行和验收记录不变', async t => {
  const app = await baseline()
  t.after(app.close)
  await app.request('/tasks/5/accept', { runId: app.rows[0].id })
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const snapshot = () => ['runs', 'acceptances', 'acceptance_checks'].map(table => sha(JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())))
  const before = snapshot()
  const version = () => db.prepare('PRAGMA data_version').get()
  const start = version()
  for (const row of app.rows) {
    const { output } = await app.request(`/runs/${row.id}/report`)
    assert.equal(sha(output), sha(row.output))
    const { sections } = read(output, row.id)
    assert.ok(sections.every(s => s.source?.id === row.id && s.source.digest === sha(output)))
    if (row.taskId !== 8) {
      const lines = row.output.match(/[^\n]*\n|[^\n]+$/g)!
      const starts = row.taskId === 5 ? [1,9,28,30,48,58,66,74,84,86,100,113,141] : [1,3,7,15,23,41,49,57,65]
      assert.deepEqual(sections.map(s => s.source?.startLine), starts)
      for (const [i, s] of sections.entries()) {
        const end = (starts[i + 1] ?? lines.length + 1) - 1
        assert.equal(s.source?.endLine, end)
        assert.equal(sha(body(s)), sha(lines.slice(starts[i] - 1, end).join('')))
      }
    } else {
      assert.equal(readArtifact(output).kind, 'json')
      assert.equal(sha(body(sections.at(-1)!)), sha(output))
      let count = 0
      function compare(section: Section, value: unknown) {
        count++
        const children = sections.filter(s => s.parentId === section.id)
        const entries = value && typeof value === 'object' ? Object.entries(value) : []
        assert.equal(children.length, entries.length)
        if (value === null || typeof value !== 'object') assert.equal(sha(body(section)), sha(JSON.stringify(value)))
        for (const [i, [key, item]] of entries.entries()) {
          assert.equal(sha(children[i].title), sha(Array.isArray(value) ? `[${key}]` : key))
          compare(children[i], item)
        }
      }
      compare(sections[0], JSON.parse(row.output))
      assert.equal(count + 1, sections.length)
    }
    console.log({ task: row.taskId, sections: sections.length, digest: sha(output) })
  }
  assert.deepEqual(snapshot(), before)
  assert.deepEqual(version(), start)
})
