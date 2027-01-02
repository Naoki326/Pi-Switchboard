import { hash } from 'node:crypto'
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { isStage } from '../../src/delivery-facts.ts'
import type { Revision, Task } from '../../src/model.ts'
import { waiting } from '../../src/progress.ts'
import type { serve } from '../../test/fixture.ts'
import { original, reviewCopy, writeCopy } from './files.ts'

function publicPath(path: string) {
  if (!isAbsolute(path) || lstatSync(resolve(path)).isSymbolicLink()) throw Error('请用独立公开材料的绝对路径，不能用链接')
  const canonical = realpathSync(path)
  for (const privateDir of [homedir(), process.env.PI_CODING_AGENT_DIR]) {
    if (!privateDir) continue
    const dir = existsSync(privateDir) ? realpathSync(privateDir) : resolve(privateDir)
    if (canonical === sep || (canonical + sep).startsWith(dir + sep) || (dir + sep).startsWith(canonical + sep)) {
      throw Error('材料须独立于主目录和 Pi 配置')
    }
  }
  return canonical
}

function copyA(a: string, project: string) {
  const bytesByName = new Map<string, Buffer>()
  const files = readdirSync(a)
  if (files.length !== 3 || files.some(name => !Object.hasOwn(original, name))) throw Error('仅接收原版 A 的三个文件')
  mkdirSync(project)
  for (const [name, digest] of Object.entries(original)) {
    const path = join(a, name)
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.nlink !== 1) throw Error(`原版 A 不能是链接：${name}`)
    const bytes = readFileSync(path)
    if (hash('sha256', bytes) !== digest) throw Error(`不是原版 A：${name}`)
    bytesByName.set(name, bytes)
  }
  writeCopy(project, bytesByName)
}

async function pin(dir: string, root: string, manifest: string, roles: Record<string, string>) {
  const { readMethodSources, checkHandbook } = await import('../../src/method-package.ts')
  const { registerMethods, selectMethod } = await import('../../src/method-catalog.ts')
  const { methodSnapshot } = await import('../../src/pi-method-box.ts')
  const sources = readMethodSources(root, manifest)
  const skill = 'skills/pstack-poteto-mode'
  const book = `${skill}/playbooks/bug-fix.md`
  if (sources.length !== 1 || sources[0].kind !== 'directory' || sources[0].entry !== `${skill}/SKILL.md`) {
    throw Error('请指定一份完整的 pstack-poteto-mode 包和来源清单')
  }
  const [{ name, revision, disableModelInvocation }] = registerMethods(dir, sources)
  const method = { name, revision }
  const pkg = selectMethod(dir, method)
  const needs = pkg.requirements?.[book]
  if (name !== 'pstack-poteto-mode' || !disableModelInvocation || needs?.worker !== `${skill}/worker.md`) {
    throw Error(`${book} 缺少手动入口或工作者约定`)
  }
  if (!needs.roles?.['bug-fix']) throw Error(`${book} 未声明修复角色模型`)
  const { blockers } = checkHandbook(pkg, book, { roles }, 'denied')
  if (blockers.length) throw Error(blockers.join('；'))
  const { workerError } = methodSnapshot(pkg)
  if (workerError) throw Error(workerError)
  return method
}

function browserEnvironment(): NodeJS.ProcessEnv {
  function executable(path: string) {
    try {
      if (!lstatSync(path).isFile() || realpathSync(path) !== path) throw Error('须为无链接的普通文件')
      accessSync(path, constants.X_OK)
    } catch (error) { throw Error(`受管离线浏览器不可用：${path}：${error}`) }
  }
  if (process.platform === 'win32') {
    executable(join(import.meta.dirname, '../../node_modules/.sb-tools/browser/chrome-headless-shell.exe'))
    return { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }
  }
  if (process.platform === 'linux') {
    // openLinuxWorkspace mounts this runtime read-only and sets CHROME inside the box.
    const bundle = '/var/lib/pi-switchboard/runtime/browser'
    executable(join(bundle, 'chrome'))
    executable(join(bundle, 'chrome-headless-shell-linux64/chrome-headless-shell'))
    return {}
  }
  const browsers = process.env.SWITCHBOARD_MAC_BROWSERS
  if (!browsers || !isAbsolute(browsers)) throw Error('缺少受管离线浏览器目录 SWITCHBOARD_MAC_BROWSERS')
  const bundle = realpathSync(browsers)
  executable(join(bundle, 'chromium_headless_shell-1260/chrome-headless-shell-mac-arm64/chrome-headless-shell'))
  return { SWITCHBOARD_MAC_BROWSERS: bundle }
}

async function checkListing(baseUrl: string, models: string[]) {
  const { Agent, fetch } = await import('undici')
  const direct = new Agent({ maxResponseSize: 1 << 20 })
  try {
    const response = await fetch(`${baseUrl}/models`, { dispatcher: direct, redirect: 'error', signal: AbortSignal.timeout(5000) })
      .catch(error => { throw Error(`无法查询本机模型列表：${error}`) })
    if (!response.ok) throw Error(`本机模型列表返回 ${response.status}`)
    const { data } = await response.json() as { data?: { id: string }[] }
    if (!Array.isArray(data)) throw Error('无法核实本机模型列表')
    const missing = models.filter(id => !data.some(item => item?.id === id))
    if (missing.length) throw Error(`本机列表缺少模型 ${missing.join('、')}`)
  } finally { await direct.destroy() }
}

type Reader = Pick<Awaited<ReturnType<typeof serve>>, 'request'>

export async function observe(app: Reader, taskId: number, runId: string, timeout = 600_000) {
  const deadline = Date.now() + timeout
  async function get(path: string) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw Error('试用超时')
    const expiry = Promise.withResolvers<never>()
    const timer = setTimeout(() => expiry.reject(Error('试用超时')), remaining)
    try { return await Promise.race([app.request(path), expiry.promise]) }
    finally { clearTimeout(timer) }
  }
  try { return await poll(get, taskId, runId) }
  catch (error) { return { kind: 'EVIDENCE', taskId, runId, reason: `未核实交付：${error}` } as const }
}

async function poll(get: Reader['request'], taskId: number, runId: string) {
  while (true) {
    const tasks: Task[] = await get('/tasks')
    const task = tasks.find(item => item.id === taskId)
    const origin = task?.runs.find(r => r.id === runId)
    if (!task || !origin) throw Error('找不到本次派发的执行')
    const latest = task.runs[0]
    const { status, submission, revision, error, method } = latest
    const receipt = { taskId, runId, lastRun: latest.id, status, error, method, submission: submission?.id ?? null,
      reviews: task.reviews.length, revision }
    const questions = waiting(task).filter(q => !q.answer).map(({ id, runId, text }) => ({ id, runId, text }))
    if (status !== 'running' && questions.length) return { ...receipt, kind: 'PENDING', questions } as const
    if (status === 'running' || (status === 'succeeded' && latest.nextStep)) {
      await wait(250)
      continue
    }
    if (submission && isStage(latest)) return { ...receipt, kind: 'STAGE', gaps: submission.gaps } as const
    let report
    try { report = await get(`/runs/${latest.id}/report`) }
    catch (error) { return { ...receipt, kind: 'EVIDENCE', reason: `无法核实执行报告：${error}` } as const }
    const { changes, events }: { changes?: Revision; events: unknown[] } = report
    const record = { ...receipt, events: events.length }
    if (status === 'succeeded' && submission?.kind === 'formal' && submission.id && !latest.rejectedAt &&
        revision && submission.versions.tree === revision && changes?.tree === revision && changes.base !== revision &&
        origin.inputTree === changes.base && latest.inputTree && task.projectId && latest.sourceProjectId === task.projectId) {
      return { ...record, kind: 'SUBMITTED', projectId: task.projectId, historyRoot: changes.root,
        base: changes.base, inputTree: latest.inputTree, revision, deliveryCommit: latest.deliveryCommit } as const
    }
    return { ...record, kind: 'EVIDENCE', reason: '未核实本次正式代码交付' } as const
  }
}

async function trial(args: string[]) {
  if (args.length !== 7 || args.some(value => !value.trim())) {
    throw Error('须显式指定 A 目录、公开方法包、来源清单、本机 /v1 地址及负责人、修复、复核模型 ID')
  }
  const [input, root, manifest, baseUrl, lead, developer, reviewer] = args
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/v1$/.exec(baseUrl)
  if (!port || Number(port[1]) > 65535) throw Error('只接受 http://127.0.0.1:<端口>/v1')
  const models = [...new Set([lead, developer, reviewer])]
  if (models.some(id => !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(id))) throw Error('模型 ID 无效')
  if (!['darwin', 'linux', 'win32'].includes(process.platform)) throw Error('仅在 Windows、macOS 或 Linux 原生隔离环境试用')
  const [a, pkg, source] = [input, root, manifest].map(publicPath)
  if (source.startsWith(pkg + sep)) throw Error('来源清单须放在方法包外')
  const scratch = realpathSync(tmpdir())
  if ([a, pkg].some(path => (scratch + sep).startsWith(path + sep))) throw Error('临时目录须在 A 和方法包外')
  const browser = browserEnvironment()
  const temp = mkdtempSync(join(scratch, 'order-trial-'))
  const dir = join(temp, 'workbench')
  const agentDir = join(temp, 'pi')
  let sent: { taskId: number; requestId: string; runId?: string } | undefined
  try {
    mkdirSync(dir)
    mkdirSync(agentDir)
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, { HOME: dir, PATH: '/usr/bin:/bin', PI_CODING_AGENT_DIR: agentDir, TMPDIR: temp, ...process.platform === 'win32' && { TEMP: temp, TMP: temp, USERPROFILE: dir }, ...browser })
    const project = join(temp, 'orders-start')
    copyA(a, project)
    const method = await pin(dir, pkg, source, { lead: `lab/${lead}`, 'bug-fix': `lab/${developer}`, reviewer: `lab/${reviewer}` })
    await checkListing(baseUrl, models)
    const lab = { api: 'openai-completions', baseUrl, apiKey: 'local-only', models: models.map(id => ({ id })) }
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { lab } }), { mode: 0o600 })
    const { serve } = await import('../../test/fixture.ts')
    const app = await serve(dir, agentDir, true)
    let receipt: Awaited<ReturnType<typeof observe>>
    try {
      const [selected] = await app.request('/methods')
      if (selected?.name !== method.name || selected.revision !== method.revision) throw Error('方法修订不符')
      const { id: projectId } = await app.request('/projects', { path: project })
      const member = (name: string, model: string) => {
        const reused = [lead, developer, reviewer].filter(id => id === model).length > 1
        const role = `${name}，${reused ? '复用' : '配置'} lab/${model}，未核实异构或实际能力`
        return app.request('/agents', { name, role, provider: 'lab', model })
      }
      const { id: agentId } = await member('负责人', lead)
      await member('开发者', developer)
      await member('核对者', reviewer)
      const { id } = await app.request('/tasks', { projectId,
        goal: '修复订单导出，交回可试用的副本。订单列表每页 4 条，按下单时间降序，同一时刻按订单编号升序。导出当前筛选的全部记录，保持原列和顺序，不漏、不重、不替换。空结果只留列名。保留按当前页导出的旧接口。B7 导出宽度 390 的原行，保留表头与顺序。',
        criteria: '只在隔离副本中修复和试用，不改数据，不联网，不合入，不推送，不上线。' })
      const team = await app.request(`/tasks/${id}/team`, { revision: 0, ownerAgentId: agentId, participantIds: [] })
      sent = { taskId: id, requestId: crypto.randomUUID() }
      const run = await app.request(`/tasks/${id}/runs`, { agentId, transferId: team.teamChanges[0].id,
        requestId: sent.requestId, method })
      sent.runId = run.id
      receipt = await observe(app, id, run.id)
    } finally { await app.close() }
    const record = { dir, requestId: sent.requestId, ...receipt, lead, developer, reviewer }
    if (receipt.kind === 'SUBMITTED') {
      try {
        const { historyRoot: root, revision: tree, base, lastRun } = receipt
        const selected = await reviewCopy(dir, scratch, { root, tree, base }, lastRun)
        const review = join(temp, 'order-review.json')
        const json = JSON.stringify({ ...record, kind: 'UNVERIFIED', ...selected, review })
        writeFileSync(review, json + '\n', { flag: 'wx', mode: 0o400 })
        console.log('UNVERIFIED', json)
        process.exitCode = 2
        return
      } catch (error) {
        console.log('EVIDENCE', JSON.stringify({ ...record, kind: 'EVIDENCE', reason: String(error) }))
      }
    } else console.log(receipt.kind, JSON.stringify(record))
    process.exitCode = 3
  } catch (error) {
    if (!sent) {
      for (const item of readdirSync(temp, { recursive: true, withFileTypes: true })) {
        if (item.isDirectory()) chmodSync(join(item.parentPath, item.name), 0o700)
      }
      rmSync(temp, { recursive: true })
      throw error
    }
    console.log('EVIDENCE', JSON.stringify({ dir, ...sent, kind: 'EVIDENCE', reason: `派发后未核实结果：${error}` }))
    process.exitCode = 3
  }
}

if (import.meta.main) {
  try { await trial(process.argv.slice(2)) }
  catch (error) {
    console.error('BLOCKED', error instanceof Error ? error.message : '试用中断')
    process.exitCode = 1
  }
}
