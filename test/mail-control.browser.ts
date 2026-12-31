import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { calls, launch, prepare } from './fixture.ts'
import type { Task } from '../src/model.ts'

for (const [width, height] of [[1360,900],[390,844],[320,640]]) {
  test(`私聊处理已有工作 ${width}：跨成员按名查找、启动、答复、验收、归档与恢复`, async t => {
    const app = await launch(); t.after(app.close)
    const { request } = app
    const { agentId } = await prepare(app)
    const { id } = await request('/agents', { name: '青禾', role: '独立复核', provider: 'lab', model: 'scout' })
    for (const goal of ['离线方案对比', '离线方案复测']) await request('/tasks', { goal })
    await request('/tasks/1/team', { revision: 0, ownerAgentId: agentId, participantIds: [] })
    const task = async (): Promise<Task> => (await request('/tasks'))[1]
    const browser = await chromium.launch({ executablePath: process.env.CHROME }); t.after(() => browser.close())
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: width < 500, isMobile: width < 500, locale: 'zh-CN' })
    const errors: string[] = []
    page.on('pageerror', e => errors.push(e.message))
    page.setDefaultTimeout(6000)
    const panel = page.locator('.mail-panel'), current = panel.locator('.mail-turn').last(), dialog = page.getByRole('dialog')
    const field = panel.getByLabel('对话内容')
    const shot = async (name: string) => {
      for (const el of [panel, panel.locator('.mail-detail'), ...await dialog.all()]) {
        assert.ok(await el.evaluate(e => e.scrollWidth <= e.clientWidth + 1), name)
      }
      await page.screenshot({ path: `evidence/mail-control/${width}-${name}.png` })
    }
    const send = async (text: string) => {
      await field.fill(text)
      await panel.getByText(/发给 lab \/ scout，模拟演练，不产生实际费用/).waitFor()
      await panel.getByRole('button', { name: '发送', exact: true }).click()
      await current.locator('.mail-question').filter({ hasText: text }).waitFor()
      await current.locator('.mail-control').first().waitFor()
    }
    const open = async (name: string) => {
      await current.getByRole('button', { name: '处理工作 #1', exact: true }).click()
      await dialog.getByLabel('处理方式').selectOption({ label: name })
    }
    const confirm = async (name: string) => {
      const button = dialog.getByRole('button', { name: '确认' + name, exact:true })
      if (width < 500) await button.tap(); else await button.click()
      await dialog.waitFor({ state: 'hidden' })
      await current.locator('strong[role=status]').waitFor()
      assert.match(page.url(), /#mail\//)
    }
    await page.goto(`${app.url}/#mail/new/${id}`)
    await send('查工作：离线方案')
    assert.equal(await current.locator('.mail-control').count(),2)
    await current.getByText(/找到2项候选/).scrollIntoViewIfNeeded()
    await shot('search')
    await current.locator('.mail-control').filter({hasText:'离线方案对比'}).getByText('只看这项').click()
    assert.equal(await field.inputValue(), '工作 #1 的进度')
    await send(await field.inputValue())
    await send('请启动')
    await open('启动负责人')
    assert.match(await dialog.innerText(), /负责人：北辰/)
    assert.equal(calls(app.dir).length, 3)
    assert.equal((await task()).runs.length, 0)
    await confirm('启动负责人')
    await current.getByText(/^问题 #\d+ · 北辰：哪些条件是必须满足的？$/).waitFor()
    const q = (await task()).board.find(b => b.kind === 'question')!
    const privateQuestion = `答复问题 #${q.id}：只用内网，暂不做“离线方案复测”`
    await send(privateQuestion)
    await open('答复问题')
    assert.match(await dialog.innerText(), /#1 · 离线方案对比/)
    assert.equal(await dialog.getByLabel('公开答复').inputValue(), '')
    await dialog.getByLabel('公开答复').fill('只用内网')
    await dialog.getByLabel('答复后继续执行').check()
    await shot('answer')
    await confirm('答复并继续')
    await current.getByText(/查看交付/).waitFor()
    await current.getByText(/查看交付/).click()
    await current.locator('.mail-control details details summary').click()
    await current.getByText('打开阅览器').waitFor()
    await send('验收成果')
    await open('验收成果')
    await shot('accept')
    await confirm('验收成果')
    await current.getByText(/已验收北辰/).scrollIntoViewIfNeeded()
    await shot('receipt')
    for (const action of ['归档', '恢复工作']) {
      await send(action); await open(action); await confirm(action)
    }
    const [other, result]: Task[] = await request('/tasks')
    assert.equal(result.runs.length,2); assert.equal(result.ownerAgentId, agentId)
    assert.equal(result.acceptedRunId,result.runs[0].id); assert.equal(result.archivedAt,null)
    assert.equal(result.board.find(b => b.id === q.id)?.answer,'只用内网')
    assert.equal(other.runs.length,0)
    assert.doesNotMatch(JSON.stringify([result.board, other.board]), /暂不做/)

    const requests = calls(app.dir)
    assert.equal(requests.length, 9)
    const execution = requests.filter(c => !c.input.includes('本次问题：'))
    assert.equal(execution.length, 2)
    assert.match(execution[0].input, /^工作目标：离线方案对比/m)
    assert.equal(execution[1].input, `本轮答复的是黑板 #${q.id}\n本次继续依据：只用内网`)
    assert.doesNotMatch(JSON.stringify(execution), /暂不做/)

    const mail = requests.filter(c => c.input.includes('本次问题：'))
    assert.deepEqual(mail.map(c => c.input.split('本次问题：').at(-1)), [
      '查工作：离线方案', '工作 #1 的进度', '请启动', privateQuestion, '验收成果', '归档', '恢复工作',
    ])
    const allowed = mail.slice(3).map(({ input }, i) => {
      assert.ok(input.split('\n').includes(`${i ? '原问题' : '本次问题'}：${privateQuestion}`))
      return input
    })
    const log = readFileSync(join(app.dir, 'requests.jsonl'), 'utf8').trim().split('\n')
    for (const [index, line] of log.entries()) {
      const { messages } = JSON.parse(line)
      const user = messages.findLast((m: { role: string }) => m.role === 'user')
      const input = typeof user.content === 'string' ? user.content : user.content.map((p: { text: string }) => p.text).join('')
      const privateTurn = allowed.includes(input)
      if (privateTurn) assert.match(messages[0].content, /^你是 青禾。/)
      assert.equal(line.match(/暂不做/g)?.length ?? 0, privateTurn ? 1 : 0, `模型请求 #${index + 1}`)
    }
    assert.deepEqual(errors,[])
  })
}

test('手机选定旧版退回、断线重试、错误收件人只能导航，不能授权上线或处理冲突', async t => {
  const app = await launch(); t.after(app.close)
  const browser = await chromium.launch({ executablePath: process.env.CHROME }); t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  page.setDefaultTimeout(6500)
  const { historyFixture } = await import('./version-fixture.ts')
  await historyFixture(app, { beforeLatest: async (_, selected) => {
    const contact = await app.request('/agents', { name: '青禾', role: '复核', provider: 'lab', model: 'scout' })
    await page.goto(`${app.url}/#mail/new/${contact.id}`)
    const panel = page.locator('.mail-panel'), field = panel.getByLabel('对话内容')
    const version = selected.tree.slice(0,12)
    await field.fill(`退回工作 #1 版本 ${version}：请核实手机图标`)
    await panel.getByRole('button',{ name: '发送', exact:true }).tap()
    await panel.getByText('处理工作 #1').tap()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('处理方式').selectOption('reject')
    assert.equal(await dialog.getByLabel('指定交付').inputValue(), selected.runId)
    const reason = dialog.getByLabel('公开退回原因')
    assert.equal(await reason.inputValue(), '')
    await reason.fill('请核实手机图标')
    await dialog.getByText('核对全文与版本差异').waitFor()
    await page.waitForTimeout(300) // let the touch highlight fade before capturing the version
    await page.screenshot({ path: 'evidence/mail-control/390-reject.png' })
    await page.route('**/api/mail/*/work/1', async route => {
      const response = await route.fetch()
      assert.ok(response.ok()); await route.abort()
    }, { times: 1 })
    const confirm = dialog.getByRole('button', { name: '确认退回版本' })
    await confirm.tap()
    await dialog.getByRole('alert').waitFor()
    await confirm.tap()
    await panel.locator('strong[role=status]').filter({ hasText: version }).waitFor()
    const [task]: Task[] = await app.request('/tasks')
    assert.deepEqual(task.runs.filter(r => r.rejectedAt).map(r => r.id), [selected.runId])
    const decisions = task.board.filter(b => b.kind === 'decision')
    assert.equal(decisions.length, 1)
    assert.match(decisions[0].text, /请核实手机图标/)
    await field.fill(`上线 #1 ${version}，冲突交给你处理`)
    await panel.getByText('确认上线', { exact: true }).tap()
    await panel.getByText(/请向这项工作的当前负责人发送上线指令/).waitFor()
    assert.equal(calls(app.dir).length, 1)
    assert.equal((await app.request('/mail')).length, 2)
    await field.fill('#1 已经上线了吗')
    await panel.getByRole('button',{ name: '发送', exact:true }).tap()
    const link = panel.getByText('找负责人北辰确认上线（不自动发送）')
    await link.waitFor(); await link.tap()
    await page.waitForURL(`**/#mail/new/${task.ownerAgentId}`)
    assert.equal(await field.inputValue(), '')
    assert.equal((await app.request('/mail')).length, 3)
    const requests = calls(app.dir)
    assert.equal(requests.length, 2)
    assert.match(requests[0].input, /本次问题：退回工作 #1 版本/)
    assert.ok((await app.request('/tasks'))[0].runs.every((r: Task['runs'][number]) => !r.release))
  } })
})
