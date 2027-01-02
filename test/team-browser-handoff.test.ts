import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { registerMethods } from '../src/method-catalog.ts'
import type { Task } from '../src/model.ts'
import { calls, temporaryRoot, waitRun } from './fixture.ts'
import { methodLab, toolResults } from './team-method-lab.ts'

const html = `<!doctype html><a style="display:block;height:48px" download="click.csv" href="#">Export</a>
<script src="data.js"></script><script src="click.js"></script>`
const script = `document.querySelector('a').onclick = function (event) {
  if (!event.isTrusted) return false
  this.textContent = crypto.randomUUID()
  this.href = URL.createObjectURL(new Blob([label, '\\n', this.textContent, '\\n'], { type: 'text/csv' }))
}`

// Sent as a Pi bash call. Only the developer's workspace launches Chrome.
const command = `node - <<'JS'
${readFileSync(new URL('./team-browser-command.cjs', import.meta.url), 'utf8')}
JS`

test('单工位接手：子执行用离线 Chrome 点击下载，重启后父分支读回并提交同一 CSV', {
  skip: !['darwin', 'linux', 'win32'].includes(process.platform), timeout: 55000,
}, async t => {
  const dir = temporaryRoot('team-browser-')
  const project = dir + '-project'
  mkdirSync(project)
  writeFileSync(join(project, 'index.html'), html)
  writeFileSync(join(project, 'data.js'), `const label = 'click'`)
  writeFileSync(join(project, 'click.js'), script)
  const { boot, waitForCrash } = await methodLab(t, dir, ({ model, prompt, results }) => {
    if (model === 'scout') {
      const worker = /^Read (.+) before anything else\./.exec(prompt)?.[1]
      if (!worker) return '缺少接手约定'
      if (!results.length) return ['read', { path: worker }]
      if (results.length === 1) return ['bash', { command, timeout: 15 }]
      return String(results[1].content)
    }
    if (!prompt.includes('本轮回报：')) {
      if (results.length) return String(results[0].content)
      return ['dispatch_team', { requests: [{ agentId: 2, returnCode: true, question: '用浏览器点击导出' }], nextStep: '读回 click.csv 并交付' }]
    }
    if (!results.length) return ['read', { path: 'click.csv' }]
    const report = String(results[0].content)
    if (!report.startsWith('click\n') || results.length > 1) return report
    return ['submit_delivery', { report, evidence: '从接续版本读取 click.csv' }]
  })
  let app = await boot("SELECT 1 FROM continuations WHERE kind='branch' AND state='ready'")
  const root = join(dir, 'source')
  mkdirSync(join(root, 'skills/check'), { recursive: true })
  const entry = 'skills/check/SKILL.md'
  writeFileSync(join(root, entry), '---\nname: check\ndescription: 验证下载\ndisable-model-invocation: true\n---\n核对导出')
  writeFileSync(join(root, 'skills/check/worker.md'), '仅在副本打开 index.html')
  const [{ name, revision }] = registerMethods(dir, [{ kind: 'directory', root, entry, source: 'examples/check', version: '1' }])
  const { id: projectId } = await app.request('/projects', { path: project })
  for (const [name, model] of [['负责人', 'lead'], ['开发者', 'scout']]) {
    await app.request('/agents', { name, role: '验证下载', provider: 'lab', model })
  }
  await app.request('/tasks', { goal: '交回点击下载的 CSV', criteria: '仅离线验证，不上线', projectId })
  const team = await app.request('/tasks/1/team', { revision: 0, ownerAgentId: 1, participantIds: [] })
  const { id } = await app.request('/tasks/1/runs', { agentId: 1, transferId: team.teamChanges[0].id, requestId: 'start', method: { name, revision } })
  await waitForCrash()
  assert.deepEqual(calls(dir).map(c => c.model), ['lead'])
  app = await boot("SELECT 1 FROM runs WHERE parentRunId IS NOT NULL AND status='succeeded'")
  await waitForCrash()
  const [dispatch, worker, download] = toolResults(dir)
  assert.ok(worker && download, '回环账本缺少子执行工具结果')
  assert.equal(dispatch.name, 'dispatch_team')
  assert.equal(worker.result, '仅在副本打开 index.html')
  assert.equal(download.model, 'scout')
  assert.equal(download.name, 'bash')
  assert.match(download.result, /^\{"chrome":/)
  const receipt = JSON.parse(download.result)
  assert.match(receipt.chrome, /^HeadlessChrome\//)
  assert.match(receipt.click, /^[\da-f-]{36}$/)

  app = await boot()
  const [task]: Task[] = await app.request('/tasks')
  const [child] = task.reviews
  assert.ok(child.revision && child.parentRunId === id)
  const next = await waitRun(app, task.runs[0].id, r => r.status === 'succeeded')
  assert.equal(next.resumedFrom, id)
  assert.ok(next.sessionId && next.sessionId !== child.sessionId)
  assert.equal(next.sessionId, task.runs[1].sessionId)
  assert.equal(next.inputTree, child.revision)
  assert.equal(next.revision, child.revision)
  assert.ok(next.deliveryCommit)
  const wire = calls(dir)
  assert.deepEqual(wire.map(c => c.model), ['lead', 'scout', 'lead'])
  assert.ok(wire[2].input.includes(receipt.sha))
  assert.ok(wire[2].input.includes(child.revision))
  const { changes } = await app.request(`/runs/${next.id}/report`)
  assert.deepEqual(changes.files, ['click.csv'])
  const bytes = execFileSync('git', ['--git-dir=' + join(dir, 'development', changes.root), 'show', next.deliveryCommit + ':click.csv'], { timeout: 5000 })
  assert.equal(bytes.toString(), `click\n${receipt.click}\n`)
  assert.equal(createHash('sha256').update(bytes).digest('hex'), receipt.sha)
  const tools = toolResults(dir)
  assert.deepEqual(tools.map(c => [c.model, c.name]), [
    ['lead', 'dispatch_team'], ['scout', 'read'], ['scout', 'bash'], ['lead', 'read'], ['lead', 'submit_delivery'],
  ])
  assert.equal(tools[3].path, 'click.csv')
  assert.equal(tools[3].result.trimEnd(), bytes.toString().trimEnd())
  assert.deepEqual(readdirSync(project).sort(), ['click.js', 'data.js', 'index.html'])
  const keepers = readFileSync(join(dir, 'keepers.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(keepers.length, 6)
  assert.equal(worker.path, keepers[2].ready)
  for (const i of [0, 2, 4]) assert.deepEqual(keepers[i + 1], { pid: keepers[i].pid, exit: 0 })
  t.diagnostic(JSON.stringify({ keepers, child: child.id, tree: child.revision, delivery: next.deliveryCommit,
    tools: tools.map(c => [c.model, c.name]), receipt, csv: bytes.toString() }))
})
