import assert from 'node:assert/strict'
import { appendFileSync, writeFileSync } from 'node:fs'
import { cpus, loadavg } from 'node:os'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { historicalDeliveries } from './historical-deliveries.ts'

const question = '仅解释范围'
const anchor = { runId: 'source', sectionId: 'legacy-source-L1-0' }
const output = '.scratch/feedback.jsonl'
writeFileSync(output, '', { flag: 'wx' })
const log = row => appendFileSync(output, JSON.stringify(row) + '\n')
const sides = []
const browser = await chromium.launch({ executablePath: process.env.CHROME, timeout: 15000 })

async function setup(side, root) {
  const { launch } = await import(pathToFileURL(resolve(root, 'test/fixture.ts')))
  const app = await launch()
  const state = { side, app, submitted: 0, requests: new Set() }
  sides.push(state)
  const db = state.db = new DatabaseSync(resolve(app.dir, 'board.sqlite'), { timeout: 5000 })
  const agent = await app.request('/agents', { name: '审核', role: '核对范围', provider: 'lab', model: 'scout' })
  state.agentId = agent.id
  await app.request('/tasks', { goal: '核对导出说明' })
  await app.request('/tasks/1/team', { revision: 0, ownerAgentId: agent.id, participantIds: [] })
  const now = new Date().toISOString()
  db.prepare(`INSERT INTO runs(id,requestId,taskId,executor,agentId,startedAt,endedAt,status,output)
    VALUES ('source','source',1,?,?,?,?,'succeeded','原说明：按当前筛选导出。')`).run(agent.name, agent.id, now, now)
  historicalDeliveries(db, ['source'])
  state.run = db.prepare('SELECT id,taskId,agentId,sourceRunId,question,feedback,status FROM runs WHERE requestId=?')
  state.counts = db.prepare(`SELECT (SELECT count(*) FROM runs) runs, (SELECT count(*) FROM mail) mail,
    (SELECT count(*) FROM acceptances) accepted, (SELECT count(*) FROM deliveries) deliveries`)
  const host = await build({ absWorkingDir: root, bundle: true, jsx: 'automatic', minify: true, write: false,
    outdir: 'dist', stdin: { resolveDir: root, loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client'
      import { flushSync } from 'react-dom'
      import { ReviewOpinion } from './web/ReviewOpinion.tsx'
      const root = createRoot(document.body)
      window.openForm = (desk, anchor) => {
        const task = desk.tasks[0]
        flushSync(() => root.render(<ReviewOpinion key={crypto.randomUUID()} task={task} desk={desk}
          run={task.runs.find(r => r.id === 'source')} anchor={anchor} refresh={async () => {}} close={() => {}}/>))
      }` } })
  state.bundle = host.outputFiles.find(file => file.path.endsWith('.js')).text
  state.desk = await app.request('/desk')
}

async function openPage(state, width) {
  const page = state.page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 960 }, hasTouch: width === 390 })
  page.setDefaultTimeout(5000)
  state.cdp = await page.context().newCDPSession(page)
  await page.goto(state.app.url + '/api/desk')
  await page.setContent('<html><head><base href="/"></head><body></body></html>')
  await page.addScriptTag({ content: state.bundle })
  await page.evaluate(desk => {
    window.desk = desk
    document.addEventListener('click', event => {
      if (!event.target.closest('form.opinion footer button.primary')) return
      const start = performance.now()
      window.receiptStart = start
      const observer = new MutationObserver(() => {
        if (!document.querySelector('.opinion-receipt [role=status]')) return
        window.elapsed = performance.now() - start
        observer.disconnect()
      })
      observer.observe(document.body, { childList: true, subtree: true })
    }, true)
  }, state.desk)
}

async function measure(state, cold) {
  const { app, page, side, run, agentId } = state
  if (cold) await state.cdp.send('Network.clearBrowserCache')
  const selected = side === 'B' ? anchor : undefined
  await page.evaluate(value => {
    performance.clearResourceTimings()
    window.elapsed = null
    window.openForm(window.desk, value)
  }, selected)
  await page.locator('form.opinion textarea').fill(question)
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url() === app.url + '/api/tasks/1/runs' && r.request().method() === 'POST'),
    page.locator('form.opinion footer button.primary').click(),
  ])
  assert.ok(response.ok(), `HTTP ${response.status()}`)
  const request = response.request().postDataJSON()
  const receipt = await response.json()
  const status = page.locator('.opinion-receipt [role=status]')
  await status.waitFor({ state: 'visible', timeout: 3000 })
  assert.match(await status.innerText(), /已启动一次补充执行/)
  const { ms, phases } = await page.evaluate(() => {
    const start = window.receiptStart
    const ms = window.elapsed
    const url = location.origin + '/api/tasks/1/runs'
    const entry = performance.getEntriesByName(url, 'resource').at(-1)
    return { ms, phases: entry && {
      dispatch: entry.requestStart - start,
      firstByte: entry.responseStart - entry.requestStart,
      transfer: entry.responseEnd - entry.responseStart,
      receipt: start + ms - entry.responseEnd,
    } }
  })
  assert.ok(Number.isFinite(ms) && ms > 0 && ms <= 3000)
  assert.ok(request.requestId && receipt.id)
  assert.ok(!state.requests.has(request.requestId), 'first submission reused a request ID')
  state.requests.add(request.requestId)
  assert.equal(request.question, question)
  assert.equal(request.sourceRunId, 'source')
  assert.deepEqual(request.review.anchor, selected)
  const row = run.get(request.requestId)
  assert.equal(row.id, receipt.id)
  assert.equal(row.taskId, 1)
  assert.equal(row.agentId, agentId)
  assert.equal(row.sourceRunId, 'source')
  assert.equal(row.question, question)
  const feedback = JSON.parse(row.feedback)
  assert.equal(feedback.id, receipt.id)
  assert.equal(feedback.ownerAgentId, agentId)
  assert.deepEqual(feedback.anchor, selected)
  const replay = await fetch(app.url + '/api/tasks/1/runs', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request), signal: AbortSignal.timeout(5000) })
  assert.ok(replay.ok, `replay HTTP ${replay.status}`)
  assert.equal((await replay.json()).id, receipt.id)
  const deadline = performance.now() + 15000
  while (run.get(request.requestId).status === 'running') {
    assert.ok(performance.now() < deadline, 'lab did not finish')
    await sleep(5)
  }
  const rows = run.all(request.requestId)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'succeeded')
  state.submitted++
  assert.deepEqual({ ...state.counts.get() }, { runs: state.submitted + 1, mail: 0, accepted: 0, deliveries: 1 })
  return { ms: +ms.toFixed(3), phases }
}

try {
  log({ node: process.version, chrome: browser.version(), cores: cpus().length, cpu: cpus()[0].model, load: loadavg() })
  await setup('A', resolve('.scratch/base'))
  await setup('B', process.cwd())
  const results = []
  for (const width of [1440, 390]) {
    for (const state of sides) await openPage(state, width)
    for (const cold of [true, false]) for (let round = 1; round <= 5; round++) {
      const samples = new Map(sides.map(state => [state, []]))
      try {
        for (let i = 0; i < 20; i++) {
          const order = (round + i) % 2 ? sides : [...sides].reverse()
          for (const state of order) samples.get(state).push(await measure(state, cold))
        }
      } finally {
        for (const [state, entries] of samples) {
          const times = entries.map(entry => entry.ms)
          const phases = entries.map(entry => entry.phases)
          const row = { width, cold, round, side: state.side, times, phases, failures: Number(times.length !== 20),
            p95: times.toSorted((a, b) => a - b)[18], ...state.counts.get(), load: loadavg() }
          results.push(row)
          log(row)
        }
      }
    }
    for (const state of sides) await state.page.close()
  }
  for (const state of sides) assert.equal(state.submitted, 400)
  for (const width of [1440, 390]) for (const cold of [true, false]) {
    const [base, candidate] = sides.map(({ side }) => {
      const values = results.filter(r => r.width === width && r.cold === cold && r.side === side).map(r => r.p95)
      assert.equal(values.length, 5)
      return values.sort((a, b) => a - b)[2]
    })
    console.log({ width, cold, base, candidate })
    assert.ok(candidate <= 400, 'feedback receipt exceeded 400 ms')
    assert.ok(candidate <= Math.max(base * 1.15, base + 30), 'feedback receipt regression')
  }
} finally {
  await Promise.all([browser.close(), ...sides.map(async ({ db, app }) => { db?.close(); await app.close() })])
}
