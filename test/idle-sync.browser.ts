import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request as proxyRequest } from 'node:http'
import { chromium, type Response } from 'playwright-core'
import { launch, serve, temporaryRoot, waitRun } from './fixture.ts'
import type { Desk } from '../src/model.ts'
import type { DeskDelta } from '../src/desk-delta.ts'

test('空闲工作台不重复下载快照，发生变化后仍能刷新', { timeout: 25000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(6500)
  const upstream = new URL(app.url)
  const proxy = createServer((req, res) => {
    if (!req.url?.startsWith('/switchboard/')) { res.writeHead(404).end(); return }
    const headers = { ...req.headers, host: upstream.host }
    if (headers.origin === `http://${req.headers.host}`) headers.origin = upstream.origin
    const call = proxyRequest(upstream, {
      path: req.url.slice('/switchboard'.length), method: req.method, headers,
    }, result => { res.writeHead(result.statusCode!, result.headers); result.pipe(res) })
    call.on('error', () => res.destroy())
    req.pipe(call)
  }).listen(0, '127.0.0.1')
  t.after(() => { proxy.close(); proxy.closeAllConnections() })
  await once(proxy, 'listening')
  const address = proxy.address()
  assert(address && typeof address === 'object')
  const entry = `http://127.0.0.1:${address.port}/switchboard/`
  const endpoint = (name: string) => (response: Response) => new URL(response.url()).pathname === `/switchboard/api/${name}`
  const desk = endpoint('desk')
  const mail = endpoint('mail')
  await app.request('/tasks', { goal: '一直保留的旧工作' })
  const initial = Promise.all([page.waitForResponse(desk), page.waitForResponse(mail)])
  await page.goto(entry + '#desk')
  for (const response of await initial) assert.equal(response.status(), 200)

  const [idleDesk, idleMail] = await Promise.all([page.waitForResponse(desk), page.waitForResponse(mail)])
  for (const response of [idleDesk, idleMail]) {
    assert.equal(response.status(), 304, `空闲时 ${response.url().split('/api/')[1]} 不应再返回响应体`)
    assert.equal((await response.request().sizes()).responseBodySize, 0)
  }

  const changed = page.waitForResponse(response => desk(response) && response.status() !== 304)
  await app.request('/tasks', { goal: '同步后能看到的新工作' })
  assert.equal((await changed).status(), 226)
  await page.getByText('同步后能看到的新工作', { exact: true }).first().waitFor()
  await page.getByText('一直保留的旧工作', { exact: true }).first().waitFor()

  // Headless tabs do not reliably become hidden when opening a second tab.
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  const background: string[] = []
  page.on('request', request => {
    const { pathname } = new URL(request.url())
    if (/\/api\/(desk|mail)$/.test(pathname)) background.push(pathname)
  })
  const witness = await browser.newPage()
  const witnessIdle = witness.waitForResponse(response => new URL(response.url()).pathname === '/api/mail' && response.status() === 304, { timeout: 6500 })
  await witness.goto(app.url)
  await witnessIdle
  assert.deepEqual(background, [])

  await app.request('/tasks', { goal: '切回后看到的工作' })
  const resumed = Promise.all([page.waitForResponse(desk), page.waitForResponse(mail)])
  await page.evaluate(() => {
    Reflect.deleteProperty(document, 'hidden')
    document.dispatchEvent(new Event('visibilitychange'))
  })
  const [refreshedDesk, refreshedMail] = await resumed
  assert.equal(refreshedDesk.status(), 226)
  assert.equal(refreshedMail.status(), 304)
  await page.getByText('切回后看到的工作', { exact: true }).first().waitFor()
  await page.getByText('同步后能看到的新工作', { exact: true }).first().waitFor()
})

test('演练工作列表只传执行问题的摘要，打开工作能读到原文且切换不重置布局', { timeout: 40000 }, async t => {
  const root = temporaryRoot('idle-sync-practice-')
  const app = await serve(root, root, false, true)
  t.after(app.close)
  async function request(path: string, body?: object) {
    const response = await fetch(app.url + '/practice/api' + path, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    if (!response.ok) throw Error(await response.text())
    return response.json()
  }
  const initial: Desk = await request('/desk')
  const agentId = initial.agents.find(a => a.model === 'scout')!.id
  const projectId = initial.projects[0].id
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const question = '核实原始数据。'.repeat(40) + '这是原文的末尾标记。'
  const task = await request('/tasks', { goal: '查看补充内容原文', agentId, projectId })
  const other = await request('/tasks', { goal: '未打开的另一项工作', agentId, projectId })
  for (const { id } of [task, other]) {
    const source = await request(`/tasks/${id}/runs`, { agentId, requestId: crypto.randomUUID() })
    await waitRun({ ...app, request }, source.id, r => r.status === 'succeeded')
    const run = await request(`/tasks/${id}/runs`, { agentId, question, sourceRunId: source.id, requestId: crypto.randomUUID() })
    await waitRun({ ...app, request }, run.id, r => r.status === 'succeeded')
  }
  const page = await browser.newPage({ viewport: { width: 500, height: 900 } })
  page.setDefaultTimeout(6500)
  const desk = (response: Response) => new URL(response.url()).pathname === '/practice/api/desk' && response.status() === 200
  const list = page.waitForResponse(desk)
  await page.goto(app.url + '/practice/#desk')
  const previews: Desk = await (await list).json()
  assert.equal(previews.tasks.find(t => t.id === task.id)?.runs[0].question, question.slice(0, 160) + '…')
  assert.equal(previews.tasks.find(t => t.id === other.id)?.runs[0].question, question.slice(0, 160) + '…')

  const opened = page.waitForResponse(desk)
  await page.evaluate(id => { location.hash = `#desk/${id}` }, task.id)
  const details: Desk = await (await opened).json()
  assert.equal(details.tasks.find(t => t.id === task.id)?.runs[0].question, question)
  assert.equal(details.tasks.find(t => t.id === other.id)?.runs[0].question, question.slice(0, 160) + '…')
  await page.getByText(question, { exact: true }).first().waitFor({ state: 'attached' })
  await page.getByRole('button', { name: '对照', exact: true }).click()
  await page.evaluate(id => { location.hash = `#desk/${id}` }, other.id)
  await page.getByRole('heading', { name: '未打开的另一项工作', exact: true }).first().waitFor()
  assert.equal(await page.getByRole('button', { name: '对照', exact: true }).getAttribute('aria-pressed'), 'true')

  const change = page.waitForResponse(response => new URL(response.url()).pathname === '/practice/api/desk' && response.status() === 226)
  await request(`/tasks/${task.id}/archive`, { archived: true })
  const body: DeskDelta = await (await change).json()
  assert.deepEqual(body.tasks?.upsert.map(row => row.id), [task.id])
  await page.getByRole('heading', { name: '未打开的另一项工作', exact: true }).first().waitFor()
})
