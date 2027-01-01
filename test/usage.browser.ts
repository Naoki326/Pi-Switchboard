import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

async function usagePage(t: TestContext, attempts?: object[]) {
  const bundle = await build({ write: false, bundle: true, jsx: 'automatic', outdir: 'memory',
    stdin: { loader: 'tsx', resolveDir: process.cwd(), contents: `
      import { createRoot } from 'react-dom/client'
      import { Usage } from './web/Usage.tsx'
      const root = createRoot(document.body)
      window.show = (id, active) => root.render(<Usage kind="run" id={id} active={active} lab={false} />)
      window.show('one', false)` } })
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 300, height: 800 }, timezoneId: 'UTC' })
  page.setDefaultTimeout(3500)
  const requests: string[] = []
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/instance/') return route.fulfill({ contentType: 'text/html', body: '<body></body>' })
    requests.push(path)
    const single = { recorded: 1, count: 1, total: 107, input: 35, output: 7, cacheRead: 60, cacheWrite: 5,
      elapsed: 1500, replies: 1, compactions: 0, context: 107, window: 100000, cost: null, hitRate: 0.6 }
    return route.fulfill({ json: { single, requests: attempts, reused: true, session: { ...single, total: 214 },
      task: { ...single, total: 321, cost: 0.000014, estimated: true } } })
  })
  await page.goto('http://127.0.0.1/instance/')
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.css'))!.text })
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.js'))!.text })
  const summary = page.getByText('用量统计')
  await summary.waitFor()
  return { page, summary, requests }
}

test('usage stays collapsed without fetching, loads relative to the instance and fits a narrow panel', { timeout: 15000 }, async t => {
  const { page, requests, summary } = await usagePage(t)
  assert.deepEqual(requests, [])
  await summary.click()
  await page.getByText('60%', { exact: true }).waitFor()
  assert.deepEqual(requests, ['/instance/api/usage/run/one'])
  assert.match(await page.locator('dl').innerText(), /费用\s*未知/)
  assert.match(await page.locator('body').innerText(), /未记录出口尝试.*额度与刷新未知/)
  await page.getByRole('button', { name: '本会话' }).click()
  await page.getByText('214', { exact: true }).waitFor()
  await page.getByRole('button', { name: '整项工作' }).click()
  await page.getByText('321', { exact: true }).waitFor()
  await page.getByText('费用（估算）').waitFor()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await summary.click()
  await page.locator('dl').waitFor({ state: 'detached' })
  await page.evaluate(`window.show('two', true)`)
  await summary.click()
  await page.getByText('60%', { exact: true }).waitFor()
  assert.deepEqual(requests, ['/instance/api/usage/run/one', '/instance/api/usage/run/two'])
})

test('本次出口区分排队、发送、在途和远端未知，不把本次记录算作整项工作', { timeout: 15000 }, async t => {
  const source = 'https://secret.invalid/private'
  const { page, summary } = await usagePage(t, [
    { source, state: 'waiting', sentAt: null, requestId: 'same' }, { source, state: 'cancelled', sentAt: null, requestId: 'same' },
    { source, state: 'sending', sentAt: null }, { source, state: 'failed', sentAt: null },
    { source, state: 'finished', sentAt: 1, requestId: 'same' }, { source, state: 'unknown', sentAt: 2, requestId: 'same' },
    { source, state: 'sent', sentAt: 3, requestId: 'private-id', remaining: null, reset: null },
  ])
  await summary.click()
  await page.getByText('107', { exact: true }).waitFor()
  const body = page.locator('body')
  const text = await body.innerText()
  assert.match(text, /出口尝试 7 次.*已发送 3 次/)
  assert.match(text, /发送重试 1 次/)
  assert.match(text, /在途 1.*远端未知 1.*仍占位/)
  assert.match(text, /同来源.*可能等待.*不影响其他来源/)
  for (const state of ['排队 1', '发送中 1', '取消 1', '失败 1']) assert.ok(text.includes(state))
  assert.doesNotMatch(await body.innerHTML(), /secret|private/)
  await page.getByRole('button', { name: '整项工作' }).click()
  await page.getByText('321', { exact: true }).waitFor()
  assert.doesNotMatch(await body.innerText(), /出口尝试/)
})

test('远端未知和同源排队按来源去重显示具体核查条件', { timeout: 15000 }, async t => {
  const source = 'd4f5b39aa600'
  const missing = '缺少有效且唯一的提供方请求编号，无法自动核查。'
  const signed = '等待占位请求的签名终止凭据。重启或同源争用时复查，排队等空位期间持续核查。'
  const { page, summary } = await usagePage(t, [
    { source, state: 'unknown', sentAt: 1, recheck: missing },
    { source, state: 'waiting', sentAt: null, recheck: `${missing}\n${signed}` },
    { source, state: 'waiting', sentAt: null, recheck: `${missing}\n${signed}` },
    { source: '1045ea268cde', state: 'waiting', sentAt: null, recheck: signed },
    { source: '1045ea268cde', state: 'finished', sentAt: 2, recheck: '不应出现' },
  ])
  await summary.click()
  const first = await page.getByRole('group', { name: `来源 ${source}` }).innerText()
  assert.equal(first.split(missing).length, 2)
  assert.equal(first.split(signed).length, 2)
  assert.equal(first.split('等待或重启不代表远端已结束').length, 2)
  const waiting = await page.getByRole('group', { name: '来源 1045ea268cde' }).innerText()
  assert.match(waiting, /同来源.*占位/)
  assert.ok(waiting.includes(signed))
  assert.doesNotMatch(waiting, /不应出现|缺少|无法自动解除占位/)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
})

test('退避只归本来源，最近发送的额度信号保留零值，不沿用旧值或显示任意响应头', { timeout: 15000 }, async t => {
  const { page, summary } = await usagePage(t, [
    { source: 'd4f5b39aa600', state: 'finished', sentAt: 3, status: 429, retryAt: Date.UTC(2027, 5, 1, 12, 23, 45), remaining: 0, reset: '1m30s' },
    { source: 'd4f5b39aa600', state: 'waiting', sentAt: null },
    { source: '1045ea268cde', state: 'finished', sentAt: 2, status: 200, remaining: null, reset: '30s /private/key' },
    { source: '1045ea268cde', state: 'finished', sentAt: 1, status: 200, remaining: 99, reset: '20s' },
    { source: 'b79a00dc3443', state: 'finished', sentAt: 4, status: 429, retryAt: null, remaining: 3, reset: null },
  ])
  await summary.click()
  await page.getByText('107', { exact: true }).waitFor()
  const body = page.locator('body')
  assert.match(await body.innerText(), /来源 d4f5b39aa600/)
  const first = page.getByRole('group', { name: '来源 d4f5b39aa600' })
  const second = page.getByRole('group', { name: '来源 1045ea268cde' })
  assert.match(await first.innerText(), /429 退避至 .*12:23:45/)
  assert.match(await first.innerText(), /同来源.*可能等待.*不影响其他来源/)
  assert.match(await first.innerText(), /提供方.*剩余请求 0.*刷新 1m30s/)
  assert.match(await second.innerText(), /剩余请求 未知.*刷新 未知/)
  assert.doesNotMatch(await second.innerText(), /429|99|20s/)
  const third = page.getByRole('group', { name: '来源 b79a00dc3443' })
  assert.match(await third.innerText(), /429 退避截止时间未知/)
  assert.match(await third.innerText(), /剩余请求 3.*刷新 未知/)
  assert.doesNotMatch(await body.innerHTML(), /private|key/)
  assert.match(await body.innerText(), /不代表订阅余额/)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
})
