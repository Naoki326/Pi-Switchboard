// Billable. Run explicitly with Windows Node: node experiments/windows-live.ts
import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import { tracingChannel } from 'node:diagnostics_channel'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { getAgentDir, readStoredCredential } from '@earendil-works/pi-coding-agent'
import type { Mail } from '../src/mail.ts'
import { registerMethods, type MethodChoice } from '../src/method-catalog.ts'
import type { Agent } from '../src/model.ts'
import type { UsageReport } from '../src/usage.ts'
import { serve, temporaryRoot, waitRun } from '../test/fixture.ts'

type App = Awaited<ReturnType<typeof serve>>
const provider = 'codebuddy', model = 'glm-5.3-flash'
const selected = `${provider}/${model}`
const timeout = 120_000
const receipts: string[] = []
let phase = 'Windows 原生入口'

// The same guard runs in the trial host and in each workbench preload.
function nativeOnly() {
  tracingChannel('child_process.spawn').end.subscribe(({ process: child }) => {
    assert.doesNotMatch(child.spawnfile, /(?:^|[\\/])wsl(?:\.exe)?$/i)
    if (child.spawnargs.some((s: string) => /[\\/]pi-keeper\.ts$/.test(s))) {
      child.once('spawn', () => process.stdout.write(JSON.stringify({ host: process.pid, keeper: child.pid, platform: process.platform }) + '\n'))
    }
  })
}

function orders(base: number) {
  const [a, b, c] = [0, 1, 2].map(i => base + i * 10000 + randomInt(10000))
  return { table: `原表订单 ${a},${b},${c}，导出 ${a},${c},${c}。`, expected: `漏${b}重复${c}` }
}
const format = '只写漏掉和重复的编号，格式：漏 X，重复 Y。'
function check(text: string | null, expected: string) {
  const actual = text?.normalize('NFKC')
  const ids = expected.startsWith('漏')
    ? [actual?.match(/漏[^\d]*(\d{6})\b/)?.[1], actual?.match(/重复[^\d]*(\d{6})\b/)?.[1]]
    : actual?.match(/\d+/g)
  console.log(JSON.stringify({ expected, ids }))
  assert.deepEqual(ids, expected.match(/\d+/g))
}

async function usage(app: App, kind: 'trial' | 'mail' | 'run', id: number | string, turns = 1) {
  const { requests, single, session, task, reused }: UsageReport = await app.request(`/usage/${kind}/${id}`)
  assert.ok(requests.length && requests.every(r => r.state === 'finished' && r.status === 200 && r.sentAt && r.endedAt))
  assert.ok(single.replies && !single.running && !single.interrupted)
  for (const r of requests) receipts.push(`${kind}:${id}:${r.attemptId}`)
  assert.equal(session?.count ?? 0, kind === 'trial' ? 0 : turns)
  assert.equal(task?.count ?? 0, kind === 'run' ? 1 : 0)
  assert.equal(reused, turns > 1)
  console.log(JSON.stringify({ kind, id, finished200: requests.length, replies: single.replies, tokens: single.total }))
  return requests
}

async function mail(app: App, agentId: number, question: string, replyTo?: number) {
  const { id } = await app.request('/mail', { agentId, requestId: crypto.randomUUID(), question, replyTo })
  await app.request(`/mail/${id}/wake`, {})
  const signal = AbortSignal.timeout(timeout)
  for (;;) {
    const letters: Mail[] = await app.request('/mail')
    const m = letters.find(row => row.id === id)
    assert.ok(m)
    if (m.status !== 'queued' && m.status !== 'running') {
      assert.equal(m.status, 'succeeded')
      assert.ok(m.sessionId && m.agentId === agentId && m.provider === provider && m.model === model)
      assert.ok(m.taskId === null && m.runId === null && m.replyTo === (replyTo ?? null))
      await usage(app, 'mail', id, replyTo ? 2 : 1)
      return m
    }
    await delay(200, undefined, { signal })
  }
}

async function work(app: App, agentId: number, table: string, expected: string, method?: MethodChoice) {
  const goal = `只核对以下两张完整的三行订单表，范围仅限给出的编号，不查外部系统，没有额外数据源。${table}请正式交付核对报告，不是口头咨询。必须实际调用 submit_delivery 工具，report ${format} 逐项比对的依据写入 evidence。没有遗漏事项时不要传 gaps。不要创建附件。`
  const { id: taskId } = await app.request('/tasks', { goal, independent: true, projectId: null })
  const { id } = await app.request(`/tasks/${taskId}/runs`, { agentId, requestId: crypto.randomUUID(), method })
  const run = await waitRun(app, id, r => r.status !== 'running', timeout)
  assert.equal(run.status, 'succeeded')
  assert.ok(run.sessionId && run.agentId === agentId && run.provider === provider && run.model === model)
  assert.ok(run.taskId === taskId && run.cwd === null && run.access === null)
  assert.deepEqual(run.method, method && { ...method, invoke: true })
  console.log(JSON.stringify({ id, status: run.status, submission: run.submission?.kind, method: run.method?.name }))
  assert.equal(run.submission?.kind, 'formal')
  check(run.output, expected)
  return { taskId, session: run.sessionId, requests: await usage(app, 'run', id) }
}

async function live(dir: string) {
  const agentDir = getAgentDir()
  phase = 'BLOCKED: 需已有 Pi 配置，不能创建 auth.json 或刷新 OAuth'
  assert.ok(existsSync(join(agentDir, 'auth.json')) && readStoredCredential(provider)?.type !== 'oauth')
  const { PATH, SystemRoot } = process.env
  process.env = { PATH, SystemRoot, TEMP: dir, TMP: dir, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
    PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', SWITCHBOARD_LAB: '1', SWITCHBOARD_LAB_MODEL: selected }
  const start = () => serve(dir, agentDir, true, false, undefined, new URL(import.meta.url))
  phase = '临时工作台建员'
  const setup = await start()
  let agent: Agent
  try { agent = await setup.request('/agents', { name: '小周', role: '核对订单导出', provider, model }) }
  finally { await setup.close() }

  // runTrial owns the ledger writer only while the service is stopped.
  phase = '试单'
  const { runTrial } = await import('../src/pi-trial.ts')
  const trial = orders(100000), privateOrders = orders(200000)
  const reference = crypto.randomUUID().slice(0, 8)
  let trialId = ''
  const db = new DatabaseSync(join(dir, 'board.sqlite'))
  try {
    const answer = await runTrial(db, dir, agent, `请拟一行核对结论。${trial.table}${format}`,
      AbortSignal.timeout(timeout), id => { trialId = id })
    check(answer, trial.expected)
  } finally { db.close() }

  const first = await start()
  let original: Mail
  try {
    await usage(first, 'trial', trialId)
    phase = '私聊'
    original = await mail(first, agent.id, `本次核对批号 ${reference}，请记住，先不报批号。直接回答，不调用工具。${privateOrders.table}${format}`)
    check(original.answer, privateOrders.expected)
  } finally { await first.close() }

  phase = '重启接续'
  const app = await start()
  try {
    const reply = await mail(app, agent.id, '上一封信告诉你的核对批号是什么？只回复批号，不调用工具。', original.id)
    assert.equal(reply.sessionMode, 'resume')
    assert.equal(reply.sessionId, original.sessionId)
    assert.ok(reply.answer?.toLowerCase().includes(reference))

    phase = '并行独立工作与显式技能'
    const plain = orders(300000), hidden = orders(400000)
    const [{ name, revision }] = registerMethods(dir, [{ kind: 'single', source: '订单核对', version: '1',
      markdown: `---\nname: reconcile\ndescription: 核对当批订单\ndisable-model-invocation: true\n---\n${hidden.table}` }])
    const [plainRun, skillRun] = await Promise.allSettled([
      work(app, agent.id, plain.table, plain.expected),
      work(app, agent.id, '使用所选技能中的两张表。', hidden.expected, { name, revision }),
    ])
    phase = '独立工作'
    if (plainRun.status === 'rejected') throw plainRun.reason
    phase = '显式技能'
    if (skillRun.status === 'rejected') throw skillRun.reason
    const a = plainRun.value, b = skillRun.value
    phase = '并行范围与请求重叠'
    assert.notEqual(a.taskId, b.taskId)
    assert.equal(new Set([original.sessionId, a.session, b.session]).size, 3)
    assert.ok(a.requests.some(x => b.requests.some(y => x.sentAt! < y.endedAt! && y.sentAt! < x.endedAt!)))
  } finally { await app.close() }

  phase = '账本归属'
  const ledger = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true })
  try {
    const rows = ledger.prepare('SELECT kind, owner, attemptId FROM outbound_attempts').all()
    assert.deepEqual(rows.map(r => `${r.kind}:${r.owner}:${r.attemptId}`).sort(), receipts.sort())
  } finally { ledger.close() }
}

if (import.meta.main) {
  try {
    assert.equal(process.platform, 'win32')
    nativeOnly()
    const dir = temporaryRoot('switchboard-orders-')
    try { await live(dir); phase = '清理临时工作台' }
    finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
    console.log(`PASS ${selected} 试单、私聊、重启接续、并行独立工作与显式技能`)
  } catch (error) {
    const line = error instanceof Error && error.stack?.split('\n').find(s => s.includes('windows-live.ts:'))
    console.error(`${selected} 未通过：${phase}`, line?.match(/windows-live\.ts:\d+/)?.[0] ?? '')
    process.exitCode = 1
  }
} else if (process.send && process.env.SWITCHBOARD_LAB === '1') {
  nativeOnly()
  process.env.SWITCHBOARD_LAB_MODEL = selected
  // Do not forward workbench paths or raw provider errors.
  console.log = console.warn = console.error = () => {}
}
