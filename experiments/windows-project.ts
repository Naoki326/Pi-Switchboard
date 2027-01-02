// Billable. Run explicitly with Windows Node: node experiments/windows-project.ts
import assert from 'node:assert/strict'
import { execFileSync, type ChildProcess } from 'node:child_process'
import { hash } from 'node:crypto'
import { tracingChannel } from 'node:diagnostics_channel'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { getAgentDir, readStoredCredential } from '@earendil-works/pi-coding-agent'
import { isStage } from '../src/delivery-facts.ts'
import type { Activity, Revision, RunSummary, Task } from '../src/model.ts'
import type { UsageReport } from '../src/usage.ts'
import { serve, temporaryRoot } from '../test/fixture.ts'

type App = Awaited<ReturnType<typeof serve>>
type Keeper = { pid: number; ready: number; exited: number; code: number | null }
const provider = 'codebuddy', model = 'glm-5.3-flash'
const selected = `${provider}/${model}`
const command = 'node build.mjs && node browser.mjs'
let phase = 'Windows 原生入口'

function nativeOnly(dir?: string) {
  // The end notification is too late to prevent CreateProcess. A diagnostics subscriber's throw is deferred.
  tracingChannel('child_process.spawn').start.subscribe(event => {
    const { process: child } = event as { process: ChildProcess }
    if (/(?:^|[\\/])wsl(?:\.exe)?$/i.test(child.spawnfile)) {
      process.stderr.write('BLOCKED: WSL\n')
      process.exit(1)
    }
    if (!dir || !child.spawnargs.some(s => /[\\/]pi-keeper\.ts$/.test(s))) return
    let ready = 0
    child.on('message', (message: { type?: string }) => {
      if (message?.type === 'ready') ready = Date.now()
    })
    child.once('exit', code => {
      if (!child.pid) return
      const receipt: Keeper = { pid: child.pid, ready, exited: Date.now(), code }
      appendFileSync(join(dir, 'keepers.jsonl'), JSON.stringify(receipt) + '\n')
    })
  })
}

const original = 'function boxes(pieces, capacity) { return Math.floor(pieces / capacity) }\n'
const template = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>装箱单</title>
<h1>装箱单</h1>
<label>件数 <input id="pieces" type="number" min="0" value="25"></label>
<label>每箱容量 <input id="capacity" type="number" min="1" value="12"></label>
<a href="#" download="packing.csv">导出装箱单</a><output></output>
<script>
/* calculation */
document.querySelector('a').onclick = function (event) {
  if (!event.isTrusted) return false
  const pieces = document.querySelector('#pieces').valueAsNumber
  const capacity = document.querySelector('#capacity').valueAsNumber
  const count = boxes(pieces, capacity)
  const nonce = crypto.randomUUID()
  document.querySelector('output').textContent = count + ' 箱 · ' + nonce
  const csv = 'pieces,capacity,boxes,nonce\\n' + [pieces, capacity, count, nonce].join(',') + '\\n'
  this.href = URL.createObjectURL(new Blob([csv], {type: 'text/csv'}))
}
</script></html>\n`

const build = `import { readFileSync, writeFileSync } from 'node:fs'
import { hash } from 'node:crypto'
const html = readFileSync('page.html', 'utf8').replace('/* calculation */', () => readFileSync('boxes.js', 'utf8'))
writeFileSync('index.html', html)
console.log('built', hash('sha256', html))
`
const browser = `import assert from 'node:assert/strict'
import { hash, randomInt } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
const { chromium } = createRequire(import.meta.url)('playwright-core')
assert.equal(process.platform, 'win32')
assert.ok(process.env.CHROME, '缺少受管浏览器')
const browser = await chromium.launch({ executablePath: process.env.CHROME, headless: true })
try {
  const page = await browser.newPage({ offline: true, acceptDownloads: true })
  const url = pathToFileURL('index.html').href
  await page.goto(url)
  assert.equal(page.url(), url)
  const capacity = randomInt(2, 100)
  const full = randomInt(2, 1000) * capacity
  const seen = new Set()
  for (const pieces of [0, full, full + randomInt(1, capacity)]) {
    await page.locator('#pieces').fill(String(pieces))
    await page.locator('#capacity').fill(String(capacity))
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link').click()])
    assert.equal(download.suggestedFilename(), 'packing.csv')
    const [count, nonce] = (await page.locator('output').innerText()).split(' 箱 · ')
    const boxes = Number(count)
    assert.ok(Number.isInteger(boxes) && boxes * capacity >= pieces && (boxes - 1) * capacity < pieces)
    assert.ok(nonce && !seen.has(nonce))
    seen.add(nonce)
    await download.saveAs('packing.csv')
    const csv = readFileSync('packing.csv', 'utf8')
    assert.equal(csv, 'pieces,capacity,boxes,nonce\\n' + [pieces,capacity,count,nonce].join(',') + '\\n')
    console.log('click', pieces, capacity, nonce, hash('sha256', csv))
  }
} finally { await browser.close() }
`

function seed(project: string) {
  const files = { 'boxes.js': original, 'page.html': template, 'build.mjs': build, 'browser.mjs': browser,
    'package-lock.json': readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8') }
  mkdirSync(project)
  for (const [name, text] of Object.entries(files)) writeFileSync(join(project, name), text)
  return files
}

async function handoff(app: App, project: string) {
  const { id: projectId } = await app.request('/projects', { path: project })
  const { id: lead } = await app.request('/agents', { name: '林澄', role: '负责接续开发版本、验证和交付', provider, model })
  const { id: developer } = await app.request('/agents', { name: '小何', role: '修复网页计算逻辑，向负责人交回代码', provider, model })
  const { id: taskId } = await app.request('/tasks', { projectId,
    goal: `装箱单导出少算了最后一个没装满的箱子。件数为零时不需箱子，整箱不多算，有余数就需要额外一箱。请交付修好的离线网页和真实下载的 CSV。
负责人第一轮请直接调用 dispatch_team，把代码修复公开委派给小何（顶层 developerId 为 ${developer}，requests 仅一项，agentId 为 ${developer}），让他用 read 和 edit 修正 boxes.js，交回代码后结束分工。你安排后结束本轮，等工作台接续，不要自己替他改。
负责人接续后请核对小何的代码，在接续副本用 bash 原样执行一条命令：${command}。成功后用 submit_delivery 正式交付，说明修正内容和点击下载证据。`,
    criteria: `仅在隔离副本用工作台的 bash 工具和 Windows Node。开发者只改 boxes.js，保留函数接口，不写死答案。负责人用现有脚本生成 index.html 和 packing.csv。必须使用 playwright-core 和工作区 CHROME 点击本地文件，禁止改脚本、伪造产物、启动服务器、联网、使用宿主浏览器或 WSL。不上线、不合入。` })
  const team = await app.request(`/tasks/${taskId}/team`, { revision: 0, ownerAgentId: lead, participantIds: [] })
  phase = '负责人派发、开发者修复、负责人接续'
  const { id } = await app.request(`/tasks/${taskId}/runs`, { agentId: lead, consultantIds: [developer],
    transferId: team.teamChanges[0].id, requestId: crypto.randomUUID() })
  const signal = AbortSignal.timeout(600_000)
  for (;;) {
    const tasks: Task[] = await app.request('/tasks')
    const task = tasks.find(t => t.id === taskId)
    assert.ok(task && task.projectId === projectId && task.ownerAgentId === lead)
    const [delivery, origin] = task.runs
    if (delivery.status === 'running' || (delivery.status === 'succeeded' && delivery.nextStep)) {
      await delay(250, undefined, { signal })
      continue
    }
    console.log(JSON.stringify({ runs: [...task.runs, ...task.reviews].map(r => ({
      id: r.id, status: r.status, agentId: r.agentId, revision: r.revision, inputTree: r.inputTree, submission: r.submission?.kind,
    })) }))
    const worker = task.reviews.find(r => r.parentRunId === id && r.agentId === developer)
    assert.ok(origin?.id === id && origin.agentId === lead && origin.nextStep && origin.inputTree)
    assert.ok(worker && worker.agentId !== lead && worker.inputTree === origin.inputTree && worker.revision !== origin.inputTree)
    assert.ok(worker.revision && worker.sessionId !== origin.sessionId)
    assert.ok(delivery.agentId === lead && delivery.resumedFrom === id && delivery.sessionId === origin.sessionId)
    assert.equal(delivery.inputTree, worker.revision)
    for (const run of [origin, worker, delivery]) {
      assert.equal(run.status, 'succeeded')
      assert.ok(run.taskId === taskId && run.sourceProjectId === projectId && run.access === 'develop')
      assert.ok(run.sessionId && run.provider === provider && run.model === model)
    }
    return { origin, worker, delivery }
  }
}

async function evidence(app: App, run: RunSummary, receipts: string[]) {
  const { requests, single }: UsageReport = await app.request(`/usage/run/${run.id}`)
  assert.ok(single.replies && !single.running && !single.interrupted)
  assert.ok(requests.length && requests.every(r => r.state === 'finished' && r.status === 200 && r.sentAt && r.endedAt))
  for (const r of requests) receipts.push(`run:${run.id}:${r.attemptId}`)
  const keepers: Keeper[] = readFileSync(join(app.dir, 'keepers.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const matches = keepers.filter(k => k.ready && k.code === 0 && requests.every(r => k.ready <= r.sentAt! && r.endedAt! <= k.exited))
  assert.equal(matches.length, 1)
  const { pid } = matches[0]
  console.log(JSON.stringify({ run: run.id, member: run.agentId, keeper: pid, finished200: requests.length, replies: single.replies, tokens: single.total }))
  const { events, changes }: { events: Activity[]; changes?: Revision } = await app.request(`/runs/${run.id}/report`)
  return { pid, changes, events: events.filter(e => e.endedAt && !e.failed) }
}

async function verify(app: App, runs: Awaited<ReturnType<typeof handoff>>, files: ReturnType<typeof seed>) {
  const { origin, worker, delivery } = runs
  phase = '逐执行模型请求与跨进程委派'
  const receipts: string[] = []
  const first = await evidence(app, origin, receipts)
  const child = await evidence(app, worker, receipts)
  const last = await evidence(app, delivery, receipts)
  assert.equal(new Set([first.pid, child.pid, last.pid]).size, 3)
  assert.ok(first.events.some(e => e.tool === 'dispatch_team'))
  assert.ok(child.events.some(e => ['edit', 'write'].includes(e.tool) && /^(?:\.\/)?boxes\.js$/.test(e.path)))
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  try {
    const attempts = db.prepare('SELECT kind, owner, attemptId FROM outbound_attempts').all()
    assert.deepEqual(attempts.map(r => `${r.kind}:${r.owner}:${r.attemptId}`).sort(), receipts.sort())
  } finally { db.close() }

  phase = '接续版本、构建与正式交付'
  const { changes } = last
  assert.ok(delivery.submission?.kind === 'formal' && delivery.submission.id && !isStage(delivery) && !delivery.rejectedAt)
  assert.ok(delivery.submission.agentId === delivery.agentId && delivery.submission.versions.tree === delivery.revision)
  assert.ok(delivery.deliveryCommit && changes?.commit === delivery.deliveryCommit && changes.tree === delivery.revision)
  assert.ok(changes.base === origin.inputTree && child.changes?.root === changes.root && child.changes.tree === worker.revision)
  const completed = last.events.filter(e => e.tool === 'bash' && e.exitCode === 0)
  console.log(JSON.stringify({ tools: last.events.map(e => [e.id, e.tool, e.exitCode, e.result.length]) }))
  const checked = completed.findLast(e => /\bnode\s+(?:\.\/)?browser\.mjs\b/.test(e.detail) && e.result.includes('click '))
  const built = completed.findLast(e => /\bnode\s+(?:\.\/)?build\.mjs\b/.test(e.detail) && e.result.includes('built '))
  assert.ok(built && checked && built.id <= checked.id)
  assert.ok(last.events.some(e => e.tool === 'submit_delivery' && e.id > checked.id))
  const git = (...args: string[]) => execFileSync('git', ['--git-dir=' + join(app.dir, 'development', changes.root), ...args],
    { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] })
  const commit = delivery.deliveryCommit
  assert.equal(git('rev-parse', `refs/deliveries/${delivery.id}`).trim(), commit)
  assert.equal(git('rev-parse', `${commit}^{tree}`).trim(), changes.tree)
  assert.equal(git('rev-parse', `${commit}^1^{tree}`).trim(), worker.revision)
  const blob = (ref: string, path: string) => git('cat-file', 'blob', `${ref}:${path}`)
  const fix = blob(commit, 'boxes.js')
  assert.notEqual(fix, original)
  assert.equal(fix, blob(child.changes.tree, 'boxes.js'))
  for (const [name, text] of Object.entries(files)) {
    assert.equal(blob(changes.base, name), text)
    if (name !== 'boxes.js') assert.equal(blob(commit, name), text)
  }
  const html = blob(commit, 'index.html')
  assert.equal(html, template.replace('/* calculation */', () => fix))
  assert.ok(built.result.includes('built ' + hash('sha256', html)))

  phase = '点击回执与交付树中的下载原件'
  const clicks = [...checked.result.matchAll(/^click (\d+) (\d+) ([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}) ([a-f0-9]{64})$/gm)]
  assert.equal(clicks.length, 3)
  assert.equal(new Set(clicks.map(m => m[3])).size, clicks.length)
  const [, pieces, capacity, nonce, digest] = clicks[2]
  assert.ok(Number(pieces) % Number(capacity) > 0)
  const csv = blob(commit, 'packing.csv')
  assert.equal(hash('sha256', csv), digest)
  assert.equal(csv, `pieces,capacity,boxes,nonce\n${pieces},${capacity},${Math.ceil(Number(pieces) / Number(capacity))},${nonce}\n`)
  const out = join(import.meta.dirname, '../.scratch/windows-project', delivery.id)
  mkdirSync(out, { recursive: true })
  for (const name of ['boxes.js', 'index.html', 'packing.csv']) writeFileSync(join(out, name), blob(commit, name))
  console.log(JSON.stringify({ out, submission: delivery.submission.id, tree: changes.tree, commit, clicks: clicks.length, csvSha256: digest }))
}

async function live(root: string) {
  phase = 'BLOCKED: 需已有 Pi 配置，不能创建 auth.json 或刷新 OAuth'
  const agentDir = getAgentDir()
  assert.ok(existsSync(join(agentDir, 'auth.json')) && readStoredCredential(provider)?.type !== 'oauth')
  const dir = join(root, 'board'), project = join(root, 'packing')
  mkdirSync(dir)
  const { PATH, SystemRoot } = process.env
  process.env = { PATH, SystemRoot, TEMP: dir, TMP: dir, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
    PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', SWITCHBOARD_LAB: '1', SWITCHBOARD_LAB_MODEL: selected }
  phase = '临时项目与工作台'
  const files = seed(project)
  const app = await serve(dir, agentDir, true, false, undefined, new URL(import.meta.url))
  try {
    await verify(app, await handoff(app, project), files)
    phase = '原项目未变'
    assert.deepEqual(readdirSync(project).sort(), Object.keys(files).sort())
    for (const [name, text] of Object.entries(files)) assert.equal(readFileSync(join(project, name), 'utf8'), text)
  } finally { await app.close() }
}

if (import.meta.main) {
  try {
    assert.equal(process.platform, 'win32')
    nativeOnly()
    const root = temporaryRoot('switchboard-packing-')
    try { await live(root); phase = '清理临时工作台' }
    finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }) }
    console.log(`PASS ${selected} 跨进程委派、网页修复、构建、离线点击下载与正式交付`)
  } catch (error) {
    const line = error instanceof Error && error.stack?.match(/windows-project\.ts:\d+/)?.[0]
    console.error(`${selected} 未通过：${phase}`, line ?? '')
    process.exitCode = 1
  }
} else if (process.send && process.env.SWITCHBOARD_LAB === '1') {
  nativeOnly(process.env.SWITCHBOARD_DIR)
  process.env.SWITCHBOARD_LAB_MODEL = selected
  process.env.PI_OFFLINE = '1'
  console.log = console.warn = console.error = () => {}
}
