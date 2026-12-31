import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import type { Task } from '../src/model.ts'
import { calls, launch, waitRun } from './fixture.ts'

async function ask(t: TestContext, goal: string, criteria: string, input: object, split = false) {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const agent = await request('/agents', { name: '林深', role: '协调', provider: 'lab', model: 'lead' })
  const { id } = await request('/tasks', { goal, criteria, context: '待决演练=' + JSON.stringify(input) })
  const team = split && await request(`/tasks/${id}/team`, { revision: 0, ownerAgentId: agent.id, participantIds: [] })
  const run = await request(`/tasks/${id}/runs`, { requestId: 'ask', agentId: agent.id, transferId: team.teamChanges?.[0].id })
  const done = await waitRun(app, run.id, r => r.status === 'succeeded')
  const read = async () => (await request('/tasks') as Task[]).find(task => task.id === id)!
  const question = (await read()).board.find(b => b.kind === 'question')
  assert.ok(question, done.output)
  const answer = (text: string, resume = false) => request(`/board/${question.id}/answer`, { text, resume })
  return { app, read, question, answer }
}

test('只记录短答：仅替换指定条目中的范围，保留同名条目和其他约束，不重复决定或执行', async t => {
  const line = '导出全部记录并保留列顺序'
  const { app, read, answer, question } = await ask(t, '生成两种报表', `${line}\n${line}\n保留表头`, {
    question: '第一份报表导出全部还是仅筛选结果？',
    requirement: { key: '1:1', quote: '导出全部记录', options: [
      { answer: '全部', replacement: '导出全部记录' }, { answer: '仅筛选结果', replacement: '只导出筛选结果' },
    ] },
  })
  await answer('仅筛选结果')
  await answer('仅筛选结果')
  const after = await read()
  assert.equal(after.criteria, `只导出筛选结果并保留列顺序\n${line}\n保留表头`)
  const decisions = after.board.filter(b => b.kind === 'decision')
  assert.equal(decisions.length, 1)
  assert.equal(after.requirements![1].original, line)
  assert.equal(after.requirements![1].decision, decisions[0].id)
  assert.match(decisions[0].text, new RegExp(`问题 #${question.id}`))
  assert.equal(after.board.find(b => b.id === question.id)?.answer, '仅筛选结果')
  assert.equal(after.runs.length, 1)
  assert.equal(calls(app.dir).length, 1)
})

test('没有足够依据区分对象时列出不同影响，只补充对象即可在原问题答复', async t => {
  const { answer, read } = await ask(t, '周报发送', '甲组周一发送\n乙组周一发送', {
    question: '发送时间定在周一还是周日？',
    requirement: { quote: '周一', options: [
      { answer: '周一', replacement: '周一' }, { answer: '周日', replacement: '周日' },
    ] },
  })
  await assert.rejects(answer('周日', true), /1:1.*甲组周日发送.*1:2.*乙组周日发送.*未更改/)
  const pending = await read()
  assert.equal(pending.runs.length, 1)
  assert.equal(pending.board[0].answer, null)
  assert.equal(pending.criteria, '甲组周一发送\n乙组周一发送')
  await answer('1:2：周日')
  assert.equal((await read()).criteria, '甲组周一发送\n乙组周日发送')
})

test('答复与提问后生效的决定冲突时说明两版要求和影响，不提交旧改动或接续', async t => {
  const { app, answer, read } = await ask(t, '日志留存', '保留一周', {
    question: '保留一周还是一年？',
    requirement: { quote: '一周', options: [
      { answer: '一周', replacement: '一周' }, { answer: '一年', replacement: '一年' },
    ] },
  })
  await app.request('/tasks/1/requirements', { key: '1:1', decision: 0, text: '保留三天' })
  await assert.rejects(answer('一年', true), /1:1.*保留三天.*保留一年.*未更改/)
  const task = await read()
  assert.equal(task.criteria, '保留三天')
  assert.equal(task.board[0].answer, null)
  assert.equal(task.runs.length, 1)
})

test('负责人拆分后，明确选择只传递给已引用该条的工作；讨论和决定标签不生效', async t => {
  const { app, answer, read } = await ask(t, '提供样本', '格式 CSV\n按日期排序', {
    question: '样本格式用 CSV 还是 JSON？',
    requirement: { quote: 'CSV', options: [
      { answer: 'CSV', replacement: 'CSV' }, { answer: 'JSON', replacement: 'JSON' },
    ] },
  }, true)
  const children = async () => (await app.request('/tasks') as Task[]).filter(t => t.parentTaskId === 1).sort((a, b) => a.id - b.id)
  const [linked, other] = await children()
  assert.equal(linked.criteria, '核对样本\n格式 CSV')
  assert.equal(other.criteria, '核对样本\n按日期排序')
  for (const kind of ['note', 'decision']) {
    await app.request('/tasks/1/board', { kind, requestId: kind, text: 'JSON' })
  }
  assert.equal((await read()).criteria, '格式 CSV\n按日期排序')
  await answer('我选 JSON。')
  const [changed, untouched] = await children()
  assert.equal(changed.criteria, '核对样本\n格式 JSON')
  assert.equal(changed.requirements!.at(-1)!.decision, (await read()).requirements![1].decision)
  assert.deepEqual(untouched.requirements, other.requirements)
  assert.deepEqual(changed.runs, [])
})

for (const text of ['建议改用双栏', '已收到：双栏', '本轮让小林验证双栏', '单栏']) {
  test(`答复「${text}」不产生要求变更`, async t => {
    const { read, answer } = await ask(t, '页面采用单栏', '', {
      question: '页面采用单栏还是双栏？',
      requirement: { quote: '单栏', options: [
        { answer: '单栏', replacement: '单栏' }, { answer: '双栏', replacement: '双栏' },
      ] },
    })
    await answer(text)
    const task = await read()
    assert.equal(task.goal, '页面采用单栏')
    assert.equal(task.board[0].answer, text)
    assert.equal(task.requirements![0].decision, 0)
    assert.equal(task.board.length, 1)
  })
}

const scope = { quote: '全部', options: [
  { answer: '全部', replacement: '全部' }, { answer: '仅筛选结果', replacement: '仅筛选结果' },
] }

for (const question of ['原来是全部，现在选仅筛选结果还是全部？', '原来是全部、保留列顺序，现在选「仅筛选结果」还是「全部」？'])
test(`原要求只是背景，前者按实际二选一的顺序解释：${question}`, async t => {
  const { answer, read } = await ask(t, '导出全部', '', { question, requirement: scope })
  await answer('前者')
  assert.equal((await read()).goal, '导出仅筛选结果')
})

for (const question of ['全部还是仅筛选结果？仅筛选结果还是全部？', '全部、仅筛选结果、全部，选哪项？']) {
  test(`顺序不明时列出实际差异，不按参数猜测：${question}`, async t => {
    const { answer, read } = await ask(t, '导出全部', '', { question, requirement: scope })
    await assert.rejects(answer('后者', true), /导出全部.*导出仅筛选结果.*未更改/)
    assert.equal((await read()).runs.length, 1)
    await answer('仅筛选结果')
    assert.equal((await read()).goal, '导出仅筛选结果')
  })
}

test('前后取舍按原问题的顺序，不按工具参数顺序；只记录后继续用同一份决定', async t => {
  const { app, answer, read } = await ask(t, '页面采用单栏', '', {
    question: '页面采用双栏还是单栏？',
    requirement: { quote: '单栏', options: [
      { answer: '单栏', replacement: '单栏' }, { answer: '双栏', replacement: '双栏' },
    ] },
  })
  await answer('前者')
  const recorded = await read()
  assert.equal(recorded.goal, '页面采用双栏')
  const { id } = await answer('前者', true)
  await waitRun(app, id, r => r.status === 'succeeded')
  const after = await read()
  assert.equal(after.requirements![0].decision, recorded.requirements![0].decision)
  assert.equal(after.board.filter(b => b.kind === 'decision').length, 1)
  assert.match(calls(app.dir).at(-1)!.input, /^工作目标：页面采用双栏$/m)
})
