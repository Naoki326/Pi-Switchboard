import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { historicalDeliveries } from './historical-deliveries.ts'
import type { launch } from './fixture.ts'

export const team = {
  members: [
    { name: '方乔', role: '核对数据来源', instructions: '先查采样区间。', firstAssignment: '核实采样表' },
    { name: '陆明', role: '实现导出', instructions: '只改独立副本。', firstAssignment: '补充空值处理' },
  ], coordination: '两人交叉核对后交回。',
}
export const chart = { type: 'bar-chart', title: '采样时间', unit: 'ms', items: [{ label: '首次', value: 20 }, { label: '再次', value: 0 }] }
export const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
export const gallery = { type: 'gallery', title: '像素样本', images: [{ caption: '单像素', src: png }] }
export const fenced = (data: unknown, lang = 'artifact') => '```' + lang + '\n' + JSON.stringify(data) + '\n```'
export const report = [
  '# 比较记录', '## 背景', '样本来源与边界。'.repeat(150),
  '```md\n## 结论\n伪造结论\n```', '## 结论', '两种导出格式不兼容。',
  '## 交付物', '- 对照清单\n- 示例文件', '## 验证结果',
  '|对象|验证方式|结果|说明|\n|---|---|---|---|\n|导入|人工|已复核|示例|\n|导出|回归|失败|编码|\n|手机|浏览器|未验证|缺设备|',
  '## 待确认', '由谁决定导出格式？', '## 背景', '重复标题下的正文。',
  '![跟踪](https://tracker.invalid/url) [文件](file:///secret) <img src="/api/desk">',
  '<script>throw Error("禁止运行")</script>', fenced(gallery), fenced(chart), '正文末段保留。',
].join('\n\n')
export const patch = 'diff --git a/src/例.ts b/src/例.ts\n--- a/src/例.ts\n+++ b/src/例.ts\n@@ -1 +1 @@\n-old\n+new\n'
export const codeId = crypto.randomUUID()
export const revision = { root: codeId, base: 'a'.repeat(40), tree: 'b'.repeat(40), files: ['src/例.ts'], patch }

// The caller owns a new temporary instance. No model, project directory or WSL is needed.
export async function seed(app: Awaited<ReturnType<typeof launch>>) {
  const agent = await app.request('/agents', { name: '方乔', role: '归集', model: 'scout', provider: 'lab' })
  for (const goal of ['选择导出格式', '另一项工作']) await app.request('/tasks', { goal })
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  try {
    const now = new Date().toISOString()
    const add = db.prepare(`INSERT INTO runs(id, requestId, taskId, executor, agentId, startedAt, endedAt, status, output)
      VALUES (?,?,?,'方乔',?,?,?,'succeeded',?)`)
    add.run('team', 'team', 1, agent.id, now, now, JSON.stringify(team))
    add.run('report', 'report', 1, agent.id, now, now, report)
    add.run(codeId, 'code', 1, agent.id, now, now, '交付说明：修复导出。\n\n验证：首次失败，修正后再次运行。')
    add.run('foreign', 'foreign', 2, agent.id, now, now, '另一个任务的材料')
    db.prepare("UPDATE runs SET access='develop', revision=?, cwd=? WHERE id=?").run(revision.tree, app.project, codeId)
    db.prepare("INSERT INTO revisions VALUES(?,?)").run(codeId, JSON.stringify(revision))
    historicalDeliveries(db, ['team', 'report', codeId, 'foreign'])
    for (const exit of [1, 0]) db.prepare(`INSERT INTO activity(runId,tool,path,detail,result,startedAt,endedAt,failed,exitCode)
      VALUES(?,'bash','','npm test',?,?,?,?,?)`).run(codeId, '记录 ' + exit, now, now, exit, exit)
  } finally { db.close() }
}

// Deliberately different from the author of every synthetic delivery.
export async function assignOwner(app: Awaited<ReturnType<typeof launch>>, name = '顾衡') {
  const owner = await app.request('/agents', { name, role: '负责交付', model: 'scout', provider: 'lab' })
  const path = `/agents/${owner.id}/profile`
  await app.request(path, { ...await app.request(path), presets: [
    { id: 'verify', name: '复核', description: '检查交付依据', options: {} },
  ] })
  await app.request('/tasks/1/team', { ownerAgentId: owner.id, participantIds: [], revision: 0, presetId: 'verify' })
  return owner
}

// Deliberately close to the former truncation boundaries. Neither field should decide the layout.
export const background = [
  '运营同事每周要将订单明细交给财务。最近两次交接中，不同导出工具生成的文件看起来一样，导入时却出现了中文乱码和空字段错位。两次对账都因此推迟，遇到相同问题的同事还要反复询问具体导出选项。财务希望继续使用原模板，不希望每次收到文件都先手动转换编码。',
  '请对比两种导出格式，列清楚相同点和差异。优先检查空值、时间格式、编号前导零和不同换行符，说明哪些问题能在浏览器复现，哪些还需要桌面工具配合。',
  '这次只做格式调查，不接入线上数据，也不替换当前工具。使用脱敏样例记录复现步骤，把原始样例和转换后的结果分开保存。请不同成员交叉核对，保留第一次失败时的现象和重试记录，最后由负责人整理仍需业务确认的问题。',
].join('\n')
export const criteria = [
  '一、列出两种格式支持的字段和编码，说明空值、日期和订单编号的处理方式，给出可以重复核对的样例。',
  '二、逐项注明验证环境、操作步骤和实际结果。失败、未验证和不适用的情况应分开记录，不用推测替代实测。',
  '三、保留对照清单、导入记录和原始文件说明，让未参与调查的同事也能按步骤复查。',
  '四、单列上线前需要业务确认的取舍；如果暂时不能切换，说明保留原模板的影响和下一步建议。未经确认，不修改任何现有导出配置。',
].join('\n')
export async function seedReview(app: Awaited<ReturnType<typeof launch>>) {
  await seed(app)
  const owner = await assignOwner(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  try {
    db.prepare('UPDATE tasks SET goal=?, context=?, criteria=? WHERE id=1')
      .run('核对订单导出格式，确认财务模板能否继续使用', background, criteria)
    const now = new Date().toISOString()
    db.prepare(`INSERT INTO runs(id, requestId, taskId, executor, agentId, startedAt, endedAt, status, output, sourceRunId, question, choice)
      VALUES ('final','final',1,?,?,?,?,'succeeded',?,'report',?,?)`)
      .run(owner.name, owner.id, now, now, report, criteria, JSON.stringify({ id: 'verify', name: '复核' }))
    historicalDeliveries(db, ['final'])
    for (const [id, name, note] of [['fields', '方乔', '核对导入字段和格式'], ['encoding', '陆明', '重试导出编码']]) {
      const agent = name === '方乔' ? { id: 1 } : await app.request('/agents', { name, role: note, model: 'scout', provider: 'lab' })
      db.prepare(`INSERT INTO runs(id, requestId, taskId, executor, agentId, startedAt, endedAt, status, output, parentRunId)
        VALUES (?,?,1,?,?,?,?,'succeeded',?,'final')`).run(id, id, name, agent.id, now, now, report)
      db.prepare(`INSERT INTO board(taskId, runId, kind, author, text, createdAt) VALUES (1,?,'note',?,?,?)`)
        .run(id, name, note + '\n' + report, now)
    }
  } finally { db.close() }
}
