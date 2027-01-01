import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import test from 'node:test'
import { transformSync } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Task } from '../src/model.ts'
import { parseVisual, passage, readArtifact } from '../web/artifact.ts'
import { deliveries } from '../web/work.ts'
import { calls, launch } from './fixture.ts'
import { team, chart, gallery, fenced, report, seed, png, revision, codeId } from './artifact-fixture.ts'

test('组队只接受完整成员档案和协调说明，普通 JSON、缺字段、错误类型与破损围栏不冒充团队', () => {
  for (const text of [JSON.stringify(team), fenced(team, 'json')]) assert.deepEqual(readArtifact(text), { kind: 'team', proposal: team })
  for (const members of [[], ['商户'], [{ name: '商户', role: '会员' }], [...team.members, {}], [{ ...team.members[0], firstAssignment: false }]]) {
    assert.equal(readArtifact(JSON.stringify({ members, coordination: '说明' })).kind, 'json')
  }
  assert.equal(readArtifact(JSON.stringify({ members: team.members })).kind, 'json')
  assert.notEqual(readArtifact(fenced(team, 'json').slice(0,-1)).kind, 'team')
  assert.equal(readArtifact(fenced({ name: '根', children: [] }, 'mindmap')).kind, 'map')
})

test('长文先摘结论，再给交付、验证与疑问，保留失败和未验证，行号与重复标题可回查', () => {
  const index = readArtifact(report)
  assert.ok(index.kind === 'markdown' && !index.short)
  assert.equal(index.excerpts[0].text, '两种导出格式不兼容。')
  assert.deepEqual(index.excerpts.map(row => row.label), ['结论', '交付', '交付', '验证', '验证', '验证', '待确认'])
  assert.equal(index.headings.filter(h => h.title === '背景').length, 2)
  assert.equal(index.headings.filter(h => h.title === '结论').length, 1)
  for (const row of index.excerpts) assert.ok(report.split('\n')[row.line - 1].trim())
  const excerpts = index.excerpts.map(row => row.text).join('\n')
  assert.match(excerpts, /导出.*失败/)
  assert.match(excerpts, /手机.*未验证/)
  assert.match(excerpts, /由谁决定/)
  assert.doesNotMatch(excerpts, /伪造结论|代码执行成功|已验收/)
  assert.match(passage('背景'.repeat(300) + '手机未验证', 148), /手机未验证/)
  const contrast = readArtifact('## 已验证\n\n- 桌面\n\n## 未验证\n\n- 手机')
  assert.ok(contrast.kind === 'markdown')
  assert.deepEqual(contrast.excerpts.map(e => e.text), ['已验证：桌面', '未验证：手机'])
  const none = readArtifact('只描述材料。'.repeat(140))
  assert.ok(none.kind === 'markdown' && none.excerpts[0].label === '原文节选')
})

test('仅接受指定图示结构、受限 PNG 和有限非负数据；不信任图片声明', () => {
  for (const value of [chart, gallery]) assert.deepEqual(readArtifact(fenced(value)), { kind: 'visual', visual: value })
  for (const src of ['https://tracker.invalid', 'file:///test', '../secret', '/api/desk', 'data:image/svg+xml,<svg/>', 'data:image/png;base64,PHN2Zy8+', png.slice(0, -8), png + 'A'.repeat(1_400_000)]) {
    assert.equal(parseVisual(JSON.stringify({ ...gallery, images: [{ caption: '测试', src }] })), undefined)
  }
  for (const value of [-1, NaN, Infinity, '70', null]) assert.equal(parseVisual(JSON.stringify({ ...chart, items: [{ label: '项', value }] })), undefined)
  assert.equal(parseVisual(JSON.stringify({ ...chart, items: Array(41).fill(chart.items[0]) })), undefined)
  assert.equal(parseVisual(JSON.stringify({ ...gallery, images: Array(9).fill(gallery.images[0]) })), undefined)
})

// Render real TSX without a browser. This hook is scoped to the test process and removed after imports.
async function views() {
  const hooks = registerHooks({ load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' }
    if (!url.endsWith('.tsx')) return next(url, context)
    const { code } = transformSync(readFileSync(new URL(url), 'utf8'), { loader: 'tsx', jsx: 'automatic', format: 'esm' })
    return { format: 'module', shortCircuit: true, source: code }
  } })
  try { return await import('../web/Artifact.tsx') } finally { hooks.deregister() }
}

test('真实工作报告和静态阅读组件：不从 /desk 截断文字生成结论；不加载 HTML、宿主或外部资源', async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const { Report, ReadingPage } = await views()
  const task: Task = (await app.request('/desk')).tasks.find((t: Task) => t.id === 1)
  const [code, long, people] = deliveries(task)
  assert.ok(!long.output.includes('不兼容'))
  const data = await app.request('/runs/report/report')
  const summary = renderToStaticMarkup(createElement(Report, { run: long, data, asked: false, task }))
  assert.match(summary, /不兼容.*失败.*未验证.*由谁决定/s)
  assert.doesNotMatch(summary, /伪造结论|正文末段|已验收/)
  const full = renderToStaticMarkup(createElement(ReadingPage, { run: long, data, task, start: 'top', compare: false }))
  assert.match(full, /阅读目录.*完整正文.*<table>.*未验证.*正文末段保留/s)
  const index = readArtifact(data.output)
  assert.ok(index.kind === 'markdown')
  for (const item of [...index.headings, ...index.excerpts]) assert.ok(full.includes(`data-source-line="${item.line}"`))
  assert.equal(full.match(/<img /g)?.length, 1)
  assert.ok(full.includes(`src="${png}"`))
  assert.match(full, /art-chart/)
  assert.doesNotMatch(full, /<script|<iframe|<object|(?:src|href)="(?:file:|\/|http)/i)
  const proposal = renderToStaticMarkup(createElement(Report, { run: people, data: await app.request('/runs/team/report'), task, asked: false }))
  assert.match(proposal, /方乔.*核对数据来源.*核实采样表.*陆明.*补充空值处理.*交叉核对/s)
  assert.doesNotMatch(proposal, /mm-inline|firstAssignment/)
  const development = await app.request(`/runs/${codeId}/report`)
  assert.deepEqual(development.changes, revision)
  const delivered = renderToStaticMarkup(createElement(Report, { run: code, data: development, asked: false, task }))
  assert.match(delivered, /修复导出.*src\/例.ts.*下载完整补丁.*退出码 1.*退出码 0/s)
  assert.doesNotMatch(delivered, /已验收|测试通过|<iframe/)
  development.changes.files.push('额外文件')
  assert.match(renderToStaticMarkup(createElement(Report, { run: code, data: development, asked: false })), /额外文件/)
  const log = renderToStaticMarkup(createElement(Report, { run: code, asked: false,
    data: { ...development, events: [{ ...development.events[0], tool: 'read', path: 'src/a.ts', result: '文件正文', failed: 0, exitCode: null }] } }))
  assert.match(log, /<details class="art-log"><summary>执行记录与依据/)
  assert.doesNotMatch(log, /文件正文|测试通过/)
  const noCommands = renderToStaticMarkup(createElement(Report, { run: code, data: { ...development, events: [] }, asked: false }))
  assert.match(noCommands, /没有命令记录/)
  assert.doesNotMatch(noCommands, /退出码|测试通过/)
  const rejected = renderToStaticMarkup(createElement(ReadingPage, { run: people, data: { ...data, output: JSON.stringify({ members: [{ name: '商户' }] }) },
    task: { ...task, acceptedAt: new Date().toISOString(), acceptedRunId: codeId }, start: 'top', compare: false }))
  assert.doesNotMatch(rejected, /已验收|art-team/)
  assert.equal(calls(app.dir).length, 0)
})

test('显式反馈仅绑定同工作交付，防止错版重放，不发信、不执行，不扩大验收权限', async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const note = { kind: 'note', text: '关于第二次：复查编码', requestId: 'r1', artifactRunId: 'report' }
  const post = (data: object) => app.request('/tasks/1/board', data)
  await assert.rejects(post({ ...note, artifactRunId: 'foreign' }), /交付成果/)
  await assert.rejects(post({ ...note, kind: 'decision' }), /交付成果/)
  assert.deepEqual(await post(note), await post(note))
  await assert.rejects(post({ ...note, artifactRunId: codeId }), /已经提交/)
  const task: Task = (await app.request('/desk')).tasks.find((t: Task) => t.id === 1)
  assert.deepEqual(task.board.map(e => [e.text, e.runId]), [[note.text, 'report']])
  assert.equal(task.runs.length, 3)
  assert.equal(task.acceptedAt, null)
  assert.equal(task.consultations.length, 0)
  assert.equal(calls(app.dir).length, 0)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const code = db.prepare('DELETE FROM delivery_submissions WHERE runId=? RETURNING fact').get(codeId)!
  for (const state of ["status='running'", "nextStep='等待'", "parentRunId='team'", "status='failed'"]) {
    db.prepare(`UPDATE runs SET ${state} WHERE id=?`).run(codeId)
    await assert.rejects(post({ ...note, artifactRunId: codeId, requestId: state }), /不能反馈/)
    if (state === "status='running'" || state === "nextStep='等待'") {
      await assert.rejects(post({ ...note, requestId: state + '-other' }), /不能反馈/)
    }
    db.prepare("UPDATE runs SET status='succeeded', nextStep=NULL, parentRunId=NULL WHERE id=?").run(codeId)
  }
  db.prepare('INSERT INTO delivery_submissions(runId,fact) VALUES (?,?)').run(codeId, code.fact)
  db.exec("DELETE FROM delivery_submissions WHERE runId='team'")
  db.exec("INSERT INTO board(taskId,kind,author,runId,text,createdAt) VALUES(1,'question','方乔','team','请确认范围',datetime('now'))")
  await assert.rejects(post({ ...note, requestId: 'pending' }), /不能反馈/)
  db.exec("UPDATE board SET answer='已答复' WHERE kind='question'")
  await assert.rejects(post({ ...note, requestId: 'asked', artifactRunId: 'team' }), /不能反馈/)
  await app.request('/tasks/1/accept', { runId: 'report' })
  await assert.rejects(post({ ...note, requestId: 'late' }), /不能反馈/)
  await post({ kind: 'note', requestId: 'ordinary', text: '普通留言仍可用' })
})

test('节选保留勾选状态、失败标题和下级标题的否定语境，不将待办提成已验证', () => {
  const index = readArtifact('## 结论\n\n保留旧版。\n\n## 验证失败\n\n## 已验证\n\n- [x] 桌面\n- [ ] 手机\n\n### 未通过\n\n导入。\n\n## 交付物\n\n- 手册\n- 补丁')
  assert.ok(index.kind === 'markdown' && !index.short)
  const text = index.excerpts.map(e => e.text).join('\n')
  assert.match(text, /验证失败/)
  assert.match(text, /\[x\] 桌面/)
  assert.match(text, /\[ \] 手机/)
  assert.match(text, /未通过：导入/)
  assert.doesNotMatch(text, /已验证：导入/)
  assert.match(text, /手册[\s\S]*补丁/)
})

test('表格与清单中的异常可直接回查，标题标注失败时不漏掉后面的未验证与跳过', () => {
  const index = readArtifact('## 交付\n\n修复导出\n\n## 验证\n\n- 通过：本地\n- 失败：编码\n- 未验证：手机\n- 跳过：集成环境')
  assert.ok(index.kind === 'markdown')
  assert.match(index.excerpts.map(e => e.text).join('\n'), /失败：编码\n未验证：手机\n跳过：集成环境/)
  for (const state of ['未测试', '未实测', '未执行', '未运行', '未复验', '未核验']) {
    const late = readArtifact(`## 结论\n暂缓。\n## 验证\n- 桌面通过\n- 接口通过\n- 支付失败\n- 手机${state}`)
    assert.ok(late.kind === 'markdown' && !late.short)
    assert.deepEqual(late.excerpts.slice(-2).map(e => e.text), ['支付失败', `手机${state}`])
  }
  const matrix = readArtifact('## 结果对比\n\n|对象|验证结果|\n|---|---|\n|甲|通过|\n|乙|未通过|\n|丙|失败|')
  assert.ok(matrix.kind === 'markdown')
  assert.deepEqual(matrix.excerpts.map(e => [e.line, e.label]), [[5, '验证'], [6, '验证'], [7, '验证']])
})

test('不能跨小标题继承肯定状态，异常定位依据单元格而非列名，末尾限制不因前文命中而消失', () => {
  const index = readArtifact('## 已验证\n\n### 未实测\n\n手机 Safari\n\n### 仍需确认\n\n安卓系统')
  assert.ok(index.kind === 'markdown')
  assert.match(index.excerpts.map(e => e.text).join('\n'), /未实测：手机 Safari/)
  assert.doesNotMatch(index.excerpts.map(e => e.text).join('\n'), /已验证：/)
  const nested = readArtifact('## 结论\n暂不发布。\n## 已交付\n补丁和脚本\n## 未验证\n### 手机\nSafari\n## 已验证\n- 登录未运行')
  assert.ok(nested.kind === 'markdown')
  assert.deepEqual(nested.excerpts.map(e => e.text), ['暂不发布。', '已交付：补丁和脚本', '登录未运行', '未验证 · 手机：Safari'])
  const table = readArtifact('## 结论\n\n请检查。\n\n## 验证\n\n|对象|失败原因|\n|---|---|\n|甲|无|\n|乙|无|\n|支付|编码失败|\n|手机|未验证|')
  assert.ok(table.kind === 'markdown' && !table.short)
  assert.match(table.excerpts.map(e => e.text).join('\n'), /支付.*编码失败\n.*手机.*未验证/)
  for (const length of [148, 320]) {
    const text = passage('失败 0 项' + '重复'.repeat(200) + '手机未验证，因无设备', length)
    assert.match(text, /^失败 0 项.*手机未验证，因无设备$/)
    assert.ok(text.length <= length)
  }
})

test('超出安全精度的图表不展示舍入后的整数，原文可用', () => {
  const unsafe = JSON.stringify(chart).replace('"value":20', '"value":9007199254740993')
  assert.equal(parseVisual(unsafe), undefined)
  assert.equal(readArtifact(unsafe).kind, 'json')
})

test('提要保留短表的列与原文行，并区分零失败记录、后续失败和未测范围', () => {
  const result = readArtifact('## 结论\n- 上一版兼容\n- 不建议切换\n## 验证\n|项目|结果|\n|---|---|\n|旧版|失败 0 项|\n|桌面|通过|\n|支付|失败|\n|手机|未测|\n|平板|失败 0 项|\n## 待确认\n发布范围？')
  assert.ok(result.kind === 'markdown' && !result.short)
  assert.deepEqual(result.excerpts.map(e => e.line), [2, 3, 7, 8, 9, 10, 11, 13])
  assert.deepEqual(result.excerpts[4].cells, { columns: ['项目', '结果'], values: ['支付', '失败'] })
  assert.equal(result.excerpts.at(-1)?.text, '发布范围？')
  const caveat = readArtifact('## 已验证\n### 未测\n|系统|机型|\n|---|---|\n|安卓|测试机|')
  assert.ok(caveat.kind === 'markdown')
  assert.match(caveat.excerpts[0].text, /^未测：系统：安卓/)
  assert.equal(caveat.excerpts[0].cells, undefined)
})

test('宽表转文字仍同时保留中间的失败单元格和末尾的未验证说明', () => {
  const result = readArtifact(`## 结论\n暂缓。\n## 验证\n|项目|说明|结果|备注|\n|---|---|---|---|\n|支付|${'详情'.repeat(100)}|失败|${'重试'.repeat(100)}手机未验证|`)
  assert.ok(result.kind === 'markdown' && !result.short)
  for (const length of [148, 320]) {
    const text = passage(result.excerpts[1].text, length)
    assert.match(text, /^项目：支付.*结果：失败.*手机未验证$/)
    assert.ok(text.length <= length)
  }
})

test('提出意见：服务端对三种提交复查任务与交付，拒绝错版、已验收和重复退回', async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const task = async (): Promise<Task> => (await app.request('/tasks')).find((item: Task) => item.id === 1)
  const author = (await task()).runs[0].agentId
  const review = { ownerChangeId: null, projectId: null, revision: null }
  const start = (overrides = {}) => app.request('/tasks/1/runs', { agentId: author, sourceRunId: 'team',
    question: '补充说明', requestId: 'more', review, ...overrides })
  const reject = (overrides = {}) => app.request('/tasks/1/reject', { runId: codeId, revision: revision.tree,
    reason: '请重做', requestId: 'send-back', ...overrides })
  const allBlocked = async () => {
    await assert.rejects(reject())
    await assert.rejects(start())
    await assert.rejects(app.request('/tasks/1/board', { kind: 'note', text: '意见', requestId: 'note', artifactRunId: 'team' }))
  }
  await assert.rejects(start({ sourceRunId: 'foreign' }))
  await assert.rejects(start({ sourceRunId: codeId }), /版本/)
  await assert.rejects(start({ question: '   ' }))
  await assert.rejects(reject({ revision: 'wrong' }))
  await assert.rejects(reject({ runId: 'team', revision: null }))
  await assert.rejects(reject({ reason: '  ' }))
  db.exec("DELETE FROM delivery_submissions WHERE runId='report'")
  for (const state of ["status='running'", "nextStep='等待'"]) {
    db.exec(`UPDATE runs SET ${state} WHERE id='report'`)
    await allBlocked()
    db.exec("UPDATE runs SET status='succeeded',nextStep=NULL WHERE id='report'")
  }
  db.exec("INSERT INTO board(taskId,kind,author,runId,text,createdAt) VALUES(1,'question','方乔','report','继续吗',datetime('now'))")
  await allBlocked()
  db.exec("UPDATE board SET answer='已答复' WHERE kind='question'")
  await assert.rejects(start({ sourceRunId: 'report' }))
  db.prepare("UPDATE runs SET agentId=NULL WHERE id IN ('team',?)").run(codeId)
  await allBlocked()
  db.prepare("UPDATE runs SET agentId=? WHERE id IN ('team',?)").run(author, codeId)
  const [a, b] = await Promise.all([reject(), reject()])
  assert.deepEqual(a, b)
  await assert.rejects(reject({ reason: '不同原因' }))
  await assert.rejects(reject({ requestId: 'duplicate' }))
  await assert.rejects(app.request('/tasks/1/accept', { runId: codeId, revision: revision.tree }))
  await app.request('/tasks/1/accept', { runId: 'team' })
  await allBlocked()
  const after = await task()
  assert.equal(after.runs.length, 3)
  assert.deepEqual(after.board.filter(e => e.kind !== 'question').map(e => [e.runId, e.text]), [[codeId, `退回 方乔 的版本 ${revision.tree}：请重做`]])
  assert.equal(calls(app.dir).length, 0)
})

test('提出意见：过期负责人、项目范围、丢失或更换的代码树均不能启动补充', async t => {
  const app = await launch()
  t.after(app.close)
  await seed(app)
  const team = await app.request('/tasks/1/team', { revision: 0, participantIds: [], ownerAgentId: 1 })
  const start = (review: object) => app.request('/tasks/1/runs', { agentId: 1, requestId: 'modify', sourceRunId: codeId,
    question: '修复', review })
  const scope = { ownerChangeId: team.teamChanges.at(-1).id, projectId: null, revision: revision.tree }
  await assert.rejects(start({ ...scope, ownerChangeId: null }), /负责人/)
  await assert.rejects(start(scope), /代码树/)
  const { id: projectId } = await app.request('/projects', { path: app.project })
  await app.request('/tasks/1/project', { projectId })
  await assert.rejects(start(scope), /项目/)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  db.prepare("UPDATE revisions SET data=? WHERE runId=?").run(JSON.stringify({ ...revision, tree: 'other' }), codeId)
  await assert.rejects(start({ ...scope, projectId }), /代码树/)
  db.prepare('DELETE FROM revisions WHERE runId=?').run(codeId)
  await assert.rejects(start({ ...scope, projectId }), /代码树/)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM runs WHERE taskId=1').get()!.n, 3)
  assert.equal(calls(app.dir).length, 0)
})
