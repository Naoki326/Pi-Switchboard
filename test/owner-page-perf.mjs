// With OWNER_BASE, OWNER_REPLAY, CHROME and E set, run via python3 "$E/bounded.py" 3600 node test/owner-page-perf.mjs
// Save stdout to a fresh .log per run (includes server startup lines). Read with node test/owner-page-perf.mjs --report run.log
// FIRST_ROUND=1..7 resumes hot rounds after fresh warmup. SIZE=S or L selects one fixture.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, fstatSync, openSync, readFileSync, readSync, rmSync } from 'node:fs'
import { loadavg, cpus } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'
import { serve, temporaryRoot } from './fixture.ts'
import { seedOwner } from './owner-fixture.ts'
import { simulator } from './provider.ts'
import { productionRows } from './owner-dialog.ts'

function stats(values) {
  const sorted = values.toSorted((a, b) => a - b)
  return { min: sorted[0], p50: sorted[Math.ceil(sorted.length / 2) - 1],
    p95: sorted[Math.ceil(sorted.length * .95) - 1], max: sorted.at(-1) }
}

function report(file) {
  const rows = readFileSync(file, 'utf8').split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
  assert.equal(rows.filter(row => row.type === 'config').length, 1, 'Use one run per log')
  const samples = rows.filter(row => row.type === 'sample')
  const blocks = rows.filter(row => row.type === 'block')
  for (const { size, side, phase, round, n, p95, errors } of blocks) {
    const group = samples.filter(s => s.size === size && s.side === side && s.phase === phase && s.round === round)
    assert.equal(group.length, n)
    assert.equal(n, phase === 'first' ? 1 : 30)
    assert.equal(errors, 0)
    assert(group.every((s, i) => s.i === i + 1 && s.checked && s.requests === 1 && s.ms >= s.visibleMs))
    const elapsed = stats(group.map(s => s.ms))
    assert.equal(elapsed.p95, p95)
    console.log(JSON.stringify({ size, side, phase, round, n, elapsed, provider: stats(group.map(s => s.providerMs)),
      afterProvider: stats(group.map(s => s.ms - s.providerMs)), frameWait: stats(group.map(s => s.ms - s.visibleMs)) }))
  }
  const failures = rows.filter(row => row.type === 'failure')
  const { sizes, builds } = rows.find(row => row.type === 'config')
  for (const size of sizes) {
    const medians = {}
    for (const side of Object.keys(builds)) {
      const matching = blocks.filter(b => b.side === side && b.size === size)
      const hot = matching.filter(b => b.phase === 'hot')
      if (matching.filter(b => b.phase === 'warmup').length === 3 && hot.length === 7 && hot.every((b, i) => b.round === i + 1)) {
        medians[side] = stats(hot.map(b => b.p95)).p50
      }
    }
    const complete = !failures.length && rows.at(-1).type === 'closed' && Object.keys(medians).length === Object.keys(builds).length
    const delta = complete ? medians.C - medians.T0 : null
    const baselineLive404 = rows.filter(r => r.type === 'baselineLive404' && r.size === size).length
    console.log(JSON.stringify({ size, samples: samples.filter(s => s.size === size).length, baselineLive404, medians, delta,
      deltaFromPrevious: complete && builds.T ? medians.C - medians.T : null,
      thresholdMs: size === 'S' ? 150 : 400, complete, failures }))
  }
}

if (process.argv[2] === '--report') {
  report(process.argv[3])
  await new Promise(resolve => process.stdout.write('', resolve))
  process.exit(0)
}

const firstOnly = process.argv[2] === '--first-only'
assert(firstOnly || process.argv.length === 2)
const { OWNER_BASE, OWNER_REPLAY, CHROME, E, SIZE, FIRST_ROUND = '1' } = process.env
assert(OWNER_BASE && OWNER_REPLAY && CHROME && E && /^[1-7]$/.test(FIRST_ROUND))
const sizes = SIZE ? [SIZE] : ['S', 'L']
assert(sizes.every(s => ['S', 'L'].includes(s)))
const question = '整体进展如何'
const emit = row => console.log(JSON.stringify({ at: new Date(), ...row }))
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 4000 }).trim()
const root = resolve(import.meta.dirname, '..')
const old = await import(pathToFileURL(resolve(OWNER_BASE, 'test/fixture.ts')))
const previous = process.env.OWNER_PREVIOUS
const preceding = previous ? await import(pathToFileURL(resolve(previous, 'test/fixture.ts'))) : undefined
const hosts = new Map()
let stop = false, active
const browser = await chromium.launch({ executablePath: CHROME, handleSIGTERM: false,
  args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] })
process.on('SIGTERM', () => { stop = true; void browser.close() })
const runId = Date.now()

async function start(size, side) {
  const dir = temporaryRoot('owner-page-')
  const arrivals = []
  const lab = await simulator(dir, false, async () => { arrivals.push(Date.now()) })
  const boot = side === 'T0' ? old.serve : side === 'T' ? preceding.serve : serve
  let app, db, fd
  async function close() {
    if (fd !== undefined) closeSync(fd)
    db?.close()
    try { await app?.close() } finally {
      await lab.close()
      for (const path of [dir, dir + '-samples']) rmSync(path, { recursive: true, force: true })
    }
  }
  try {
    app = await boot(dir, lab.agentDir, true)
    await app.close()
    app = undefined
    seedOwner(dir, size)
    const before = productionRows(dir)
    assert.equal(before.runs, size === 'S' ? 993 : 110000)
    app = await boot(dir, lab.agentDir, true)
    assert.match(app.url, /^http:\/\/127\.0\.0\.1:\d+$/)
    db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true, timeout: 2000 })
    fd = openSync(join(dir, 'requests.jsonl'), 'r')
    let offset = 0
    emit({ type: 'seed', size, side, before })
    function wire() {
      const buf = Buffer.alloc(fstatSync(fd).size - offset)
      assert.equal(readSync(fd, buf, 0, buf.length, offset), buf.length)
      offset += buf.length
      assert.equal(arrivals.length, 1)
      const { messages } = JSON.parse(buf.toString())
      assert.equal(messages.at(-1).role, 'user')
      assert(JSON.stringify(messages.at(-1)).includes(question))
      const facts = messages[0].content.split('本轮工作事实：')[1]
      assert.equal(!!facts, side !== 'T0')
      assert(Buffer.byteLength(facts ?? '') <= 4096)
      return { arrival: arrivals.shift(), requestBytes: buf.length - 1, facts }
    }
    return { app, db, wire, close, before, id: 0 }
  } catch (error) { await close(); throw error }
}

// Observe a trusted button click without replacing any application handler or network request.
function observe(button, id) {
  return { result: new Promise((resolve, reject) => {
    button.addEventListener('click', e => {
      if (!e.isTrusted) return reject(Error('untrusted click'))
      const start = performance.now()
      let dom, visible
      function frame() {
        const now = performance.now()
        if (now - start > 15000) return reject(Error(`no visible reply ${id} at ${location.hash}`))
        const el = document.querySelector(`.mail-answer[data-mail-id="${id}"]`)
        if (el?.innerText.trim()) {
          dom ??= now
          const range = document.createRange()
          range.selectNodeContents(el)
          const seen = [...range.getClientRects()].some(r => r.width && r.height &&
            el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)))
          if (seen && el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
            if (visible) return resolve({ start: performance.timeOrigin + start, domMs: dom - start,
              visibleMs: visible - start, ms: now - start, text: el.innerText,
              prompt: el.closest('.mail-turn').querySelector('.mail-question').innerText })
            visible = now
          } else visible = undefined
        }
        requestAnimationFrame(frame)
      }
      requestAnimationFrame(frame)
    }, { once: true, capture: true })
  }) }
}

async function sample(page, host, key, memberUrl) {
  const { db, wire } = host
  const id = ++host.id
  // A hash-only transition opens a fresh conversation in the already loaded app.
  if (key.i > 1) assert.equal(await page.goto(memberUrl), null, 'Unexpected document reload')
  const editor = page.getByLabel('对话内容', { exact: true })
  await page.locator('.mail-turn').waitFor({ state: 'detached' })
  await editor.fill(question)
  const button = page.getByRole('button', { name: '发送', exact: true })
  const handle = await button.evaluateHandle(observe, id)
  await button.click()
  const { start, text, prompt, ...times } = await handle.evaluate(async x => {
    const reply = await x.result
    const click = reply.start - performance.timeOrigin
    const resources = performance.getEntriesByType('resource').filter(r => r.responseEnd >= click)
    const lastMail = resources.findLast(r => r.name.endsWith('/api/mail'))
    const desk = resources.filter(r => r.name.endsWith('/api/desk'))
    return { ...reply, mailResponseMs: lastMail && lastMail.responseEnd - click,
      deskBytes: desk.reduce((n, r) => n + r.decodedBodySize, 0) }
  })
  await handle.dispose()
  assert.equal(prompt, question)
  const row = db.prepare('SELECT * FROM mail WHERE id=?').get(id)
  assert.equal(row.status, 'succeeded')
  assert.equal(row.agentId, 1)
  assert.equal(row.replyTo, null)
  assert.equal(row.question, question)
  assert.equal(row.contextJson, null)
  const { arrival, requestBytes, facts } = wire()
  const providerMs = arrival - start
  assert(providerMs >= -2 && providerMs <= times.ms + 2)
  if (facts) {
    const expected = `关联执行 ${key.size === 'S' ? 993 : 10000} 次`
    const owner = db.prepare('SELECT taskId,reading FROM owner_answers WHERE mailId=?').get(id)
    assert.equal(owner.taskId, 7)
    const { footer } = JSON.parse(facts)
    assert(footer.includes(JSON.parse(owner.reading).version.slice(0, 12)))
    for (const content of [facts, row.answer, text]) assert(content.includes(expected) && content.includes(footer), content)
  } else {
    assert.match(text, /模拟邮件回复/)
    assert(text.includes(question) && row.answer.includes(question))
  }
  emit({ type: 'sample', ...key, id, ...times, providerMs, requestBytes, factsBytes: Buffer.byteLength(facts ?? ''),
    replyBytes: Buffer.byteLength(row.answer), requests: 1, checked: true, ...(id === 1 && { text }) })
  if (id === 1) await page.screenshot({ path: join(E, `10-page-${runId}-${key.size}-${key.side}.png`) })
  return times.ms
}

async function block(size, side, phase, round) {
  active = { size, side, phase, round }
  const name = size + side
  if (!hosts.has(name)) hosts.set(name, await start(size, side))
  const host = hosts.get(name)
  const page = await browser.newPage({ viewport: { width: 1520, height: 960 } })
  page.setDefaultTimeout(18000)
  const errors = [], values = []
  page.on('pageerror', e => errors.push(String(e)))
  page.on('response', r => {
    if (r.status() < 400) return
    const url = new URL(r.url())
    if (side !== 'C' && r.status() === 404 && r.request().method() === 'GET' &&
        url.origin === host.app.url && /^\/api\/live\/mail\/[1-9]\d*$/.test(url.pathname)) {
      // Preserve the pre-existing readiness race separately. Still require a successful letter, full wire and painted answer.
      emit({ type: 'baselineLive404', ...active, path: url.pathname })
    } else errors.push([r.status(), r.url()])
  })
  try {
    const memberUrl = `${host.app.url}/#mail/new/1`
    await page.goto(memberUrl)
    for (let i = 1; i <= (phase === 'first' ? 1 : 30); i++) {
      active = { size, side, phase, round, i }
      values.push(await sample(page, host, active, memberUrl))
      assert.deepEqual(errors, [])
      if (stop) throw Error('stopped')
    }
    assert.deepEqual(productionRows(host.app.dir), host.before)
    emit({ type: 'block', size, side, phase, round, n: values.length, errors: 0, ...stats(values), load: loadavg() })
  } finally { await page.close() }
}

try {
  const builds = {}
  const product = ['src', 'web', 'package.json', 'package-lock.json']
  const fingerprint = (dir, ref) => createHash('sha256').update(git(dir, 'diff', ref, '--', ...product)).digest('hex')
  git(OWNER_BASE, 'diff', '--quiet', 'a087684', '--', ...product)
  if (previous) git(previous, 'diff', '--quiet', '7bd84e9', '--', ...product)
  const targets = previous ? { T0: OWNER_BASE, T: previous, C: root } : { T0: OWNER_BASE, C: root }
  for (const [side, dir] of Object.entries(targets)) {
    const head = git(dir, 'rev-parse', 'HEAD')
    const changed = git(dir, 'diff', '--name-only', head, '--', ...product)
    assert(!changed || firstOnly, 'Use a clean product tree for benchmark runs')
    builds[side] = { head, changed, diff: fingerprint(dir, head), js: sha(join(dir, 'dist/app.js')), lock: sha(join(dir, 'package-lock.json')) }
  }
  for (const key of Object.keys(builds)) assert.equal(builds[key].lock, builds.C.lock)
  emit({ type: 'config', builds, runId, firstOnly, node: process.version, chrome: browser.version(), sqlite: process.versions.sqlite,
    cpus: cpus().length, load: loadavg(), sizes, FIRST_ROUND, probe: sha(import.meta.filename), provider: sha(join(root, 'test/provider.ts')),
    seed: sha(join(root, 'test/owner-fixture.ts')), replay: sha(join(OWNER_REPLAY, 'fixture.json')), command: process.argv.slice(1) })
  for (const [phase, first, last] of [['first', 0, 0], ['warmup', 1, 3], ['hot', Number(FIRST_ROUND), 7]]) {
    if (firstOnly && phase !== 'first') break
    for (let round = first; round <= last; round++) for (const size of sizes) {
      const order = Object.keys(targets)
      if (round && round % 2 === 0) order.reverse()
      for (const side of order) {
        await block(size, side, phase, round)
        assert.equal(fingerprint(root, builds.C.head), builds.C.diff, 'Candidate changed during measurement')
      }
    }
  }
} catch (error) {
  emit({ type: 'failure', ...active, error: String(error), errors: 1 })
  process.exitCode = 1
  console.error(error)
} finally {
  await browser.close()
  const closed = await Promise.allSettled([...hosts.values()].map(host => host.close()))
  for (const result of closed) if (result.status === 'rejected') {
    emit({ type: 'failure', error: String(result.reason), errors: 1 })
    process.exitCode = 1
  }
  emit({ type: 'closed' })
}
