import { fork } from 'node:child_process'
import { releaseRootMatches } from './project-resources.ts'
import { existsSync, mkdirSync, openSync, closeSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Express } from 'express'
import type { Mail } from './mail.ts'
import type { Release, Revision, ServiceVersion } from './model.ts'
import { runtime, softwareEvidence, verifySoftware } from './service-version.ts'
import { followupQueue, gitTarget, releasePlan, sameTarget } from './release-followup.ts'
import type { GitPlan } from './release-git.ts'
import { readGateway, type Gateway } from './release-gateway.ts'
import type { GitRelease } from './model.ts'
import { previewCandidate, releaseCandidate, releaseHead } from './release-candidate.ts'
import { addressedRelease } from './release-command.ts'

export type ReleaseJob = {
  id: string; taskId: number; port: number; revision: Revision; previousId?: string; previousVersion?: string
  gateway?: Gateway
  candidate?: CandidateSelection & { command: string }
  rollback?: { id: string; version: string; from: string }; git?: GitPlan; repair?: boolean
}
type CandidateSelection = { id: string; head: string; target?: string }
type Selection = { expectedId?: string | null; rollbackId?: string; candidate?: CandidateSelection }
export type Outcome = { software?: { version: string; previousId?: string }; git?: GitRelease; status: 'succeeded' | 'rolled_back' | 'failed'; message: string }
const pending = "status IN ('queued','checking','switching')"

export function releaseStore(db: DatabaseSync, project: string | undefined, target: () => GitPlan | undefined = () => undefined,
  candidateFor?: (taskId: number, runId: string) => ReturnType<typeof releaseCandidate>) {
  db.exec(`CREATE TABLE IF NOT EXISTS releases (
    id TEXT PRIMARY KEY, requestId TEXT UNIQUE NOT NULL, runId TEXT NOT NULL REFERENCES runs,
    revision TEXT NOT NULL, mailId INTEGER REFERENCES mail, status TEXT NOT NULL,
    message TEXT NOT NULL, updatedAt TEXT NOT NULL
  ) STRICT; CREATE INDEX IF NOT EXISTS releases_run ON releases(runId)`)
  if (!db.prepare("SELECT 1 FROM pragma_table_info('releases') WHERE name='repairTransferId'").get()) {
    db.exec('ALTER TABLE releases ADD COLUMN repairTransferId INTEGER REFERENCES team_changes')
  }
  for (const field of ['gitPlan','git','rollbackId','expectedId','candidate','verification']) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('releases') WHERE name=?").get(field)) db.exec('ALTER TABLE releases ADD COLUMN ' + field + ' TEXT')
  }
  const owner = db.prepare("SELECT id,agentId FROM team_changes WHERE taskId=? AND kind='transfer' ORDER BY id DESC LIMIT 1")
  const eligible = db.prepare(`SELECT d.id,d.revision FROM deliveries d JOIN tasks t ON d.taskId=t.id
    JOIN run_sources p ON t.projectId=p.id AND p.runId=d.id JOIN revisions v ON v.runId=d.id
    WHERE d.taskId=? AND p.path=? AND d.cwd=p.path AND d.access='develop' AND d.revision IS NOT NULL
      AND d.rejectedAt IS NULL ORDER BY d.startedAt DESC`)
  const versions = (taskId: number) => project ? eligible.all(taskId, project)
    .filter(r => releaseRootMatches(db, String(r.id), project)) : []
  db.exec(`CREATE TABLE IF NOT EXISTS service_switches (
    releaseId TEXT PRIMARY KEY REFERENCES releases, previousId TEXT REFERENCES service_switches,
    version TEXT NOT NULL, switchedAt TEXT NOT NULL, active INTEGER NOT NULL
  ) STRICT`)
  const switches = new Map<string, ServiceVersion>()
  const restored = new Map<string,string>()
  const intact = project && softwareEvidence(project)
  let active: ServiceVersion | undefined
  let assetsMatch: (() => boolean) | undefined
  function running() {
    return active && assetsMatch?.() && intact && intact(active.version) ? active : undefined
  }
  for (const row of db.prepare(`SELECT s.*,r.taskId,a.rollbackId FROM service_switches s JOIN releases a ON a.id=s.releaseId
    JOIN runs r ON r.id=a.runId WHERE a.status='succeeded'`).all()) {
    const service = { releaseId: String(row.releaseId), previousId: row.previousId ? String(row.previousId) : undefined,
      version: String(row.version), switchedAt: String(row.switchedAt), taskId: Number(row.taskId) }
    switches.set(service.releaseId, service)
    if (row.rollbackId) restored.set(service.releaseId,String(row.rollbackId))
    if (project && row.active) {
      active = service
      assetsMatch = verifySoftware(project,service.version,runtime)
    }
  }
  function traceSource(service: ServiceVersion) {
    let origin = service
    while (origin.previousId) {
      const prior = switches.get(origin.previousId)
      if (prior?.version !== service.version) break
      origin = prior
    }
    if (origin !== service) service.unchangedFrom = { taskId: origin.taskId, switchedAt: origin.switchedAt }
  }
  for (const service of switches.values()) traceSource(service)
  // A rollback points back into the target's lineage. Its physical predecessor
  // remains recorded, but is not a predecessor of the restored software.
  function since(step: ServiceVersion, target: ServiceVersion) {
    const tasks = new Set<number>()
    for (;;) {
      const parent = restored.get(step.releaseId) ?? step.previousId
      const prior = parent && switches.get(parent)
      if (!prior) return
      if (step.version !== prior.version) tasks.add(step.taskId)
      if (prior.version === target.version) return [...tasks]
      step = prior
    }
  }
  function compare(current?: ServiceVersion, service?: ServiceVersion): Pick<Release,'relation'|'affectedTasks'> {
    if (!current || !service || !intact || !intact(service.version)) return { relation:'unknown' }
    if (current.version === service.version) return { relation:'current' }
    const affectedTasks = since(current,service)
    if (affectedTasks) return { relation:'older', affectedTasks }
    return { relation:since(service,current) ? 'newer' : 'unknown' }
  }
  function checkSelection(runId: string, expectedId: string | null, rollbackId: string | null) {
    const current = running()
    if ((current?.releaseId ?? null) !== expectedId) throw Error('正式服务已变化，请重新核对运行版本。')
    if (rollbackId === null) return
    const service = switches.get(rollbackId)
    if (!service || !current || !db.prepare('SELECT 1 FROM releases WHERE id=? AND runId=?').get(rollbackId,runId)) throw Error('请选择本交付的历史服务记录')
    if (compare(current,service).relation !== 'older') {
      if (!intact || !intact(service.version)) throw Error('历史服务快照缺失或已损坏，无法回退。')
      throw Error('所选记录不是可核实的旧版，请重新核对。')
    }
    return { id:rollbackId, version:service.version, from:current.version }
  }
  const history = db.prepare('SELECT id,status,message,revision,updatedAt,git,rollbackId,verification FROM releases WHERE runId=? ORDER BY rowid DESC')
  function forTask(taskId: number, current = running()) {
    const ids = new Set(versions(taskId).map(r => r.id))
    let gitTarget: GitPlan | undefined
    if (ids.size) {
      try { gitTarget = target() } catch { /* A missing operator must not hide the desk. Enqueue reports the error. */ }
    }
    return (runId: string) => {
      const rows = history.all(runId) as { id: string; status: Release['status']; message: string; updatedAt: string; revision: string; git: string | null; rollbackId:string | null; verification:string | null }[]
      const releases = rows.map(row => {
        const service = switches.get(row.id)
        return { ...row, verification:row.verification ? JSON.parse(row.verification) : undefined, rollbackId:row.rollbackId ?? undefined, git: row.git ? JSON.parse(row.git) : undefined, service,
          ...row.status === 'succeeded' ? compare(current,service) : {} }
      })
      return { releasable: ids.has(runId) || undefined, gitTarget: ids.has(runId) ? gitTarget : undefined,
        runningService: ids.has(runId) || releases.length ? current : undefined,
        releases: releases.length ? releases : undefined, release: releases[0] }
    }
  }
  function note(id: string, message: string) {
    db.prepare(`INSERT INTO board(taskId,runId,kind,author,text,createdAt)
      SELECT r.taskId,r.id,'note','发布服务',?,? FROM releases a JOIN runs r ON r.id=a.runId WHERE a.id=?`)
      .run(message, new Date().toISOString(), id)
    db.prepare(`UPDATE mail SET status='succeeded',answer=? WHERE id=(SELECT mailId FROM releases WHERE id=?)`).run(message, id)
  }
  function update(id: string, status: Release['status'], message: string, git?: GitRelease, software?: Outcome['software']) {
    const item = db.prepare(`UPDATE releases SET status=?,message=?,updatedAt=?,git=? WHERE id=? AND ${pending} RETURNING revision,rollbackId`)
      .get(status, message, new Date().toISOString(), git ? JSON.stringify(git) : null, id)
    if (item && status === 'succeeded') {
      db.exec('UPDATE service_switches SET active=0 WHERE active=1')
      active = undefined
      if (software) {
        assetsMatch = project ? verifySoftware(project,software.version,runtime) : undefined
        if (!assetsMatch?.()) throw Error('运行内容与完整服务快照不符')
        const switchedAt = new Date().toISOString()
        const { taskId } = db.prepare('SELECT taskId FROM runs JOIN releases a ON a.runId=runs.id WHERE a.id=?').get(id)!
        db.prepare('INSERT INTO service_switches (releaseId,previousId,version,switchedAt,active) VALUES (?,?,?,?,1)')
          .run(id,software.previousId ?? null,software.version,switchedAt)
        active = { ...software, switchedAt, releaseId:id, taskId:Number(taskId) }
        if (item.rollbackId) restored.set(id,String(item.rollbackId))
        traceSource(active)
        switches.set(id,active)
      }
    }
    if (item && ['succeeded','failed','rolled_back','conflict'].includes(status)) note(id, `版本 ${String(item.revision).slice(0, 8)}：${message}`)
  }
  function enqueue(taskId: number, runId: string, revision: string, requestId: string, mailId?: number, repairTransferId: number | null = null, issue?: number, tag?: string) {
    return submit(taskId,runId,revision,requestId,{ mailId,repairTransferId,issue,tag })
  }
  function submit(taskId: number, runId: string, revision: string, requestId: string,
    options: Selection & { mailId?: number; repairTransferId?: number | null; issue?: number; tag?: string }) {
    const { expectedId, rollbackId = null, mailId, repairTransferId = null, issue, tag } = options
    if (!requestId?.trim() || !runId || !revision) throw Error('请指定工作、交付和版本')
    const plan = rollbackId ? undefined : releasePlan(target(),issue,tag)
    const choice = options.candidate
    let candidate: CandidateSelection | undefined = choice && { id:choice.id, head:choice.head, target:choice.target }
    const prior = db.prepare(`SELECT a.*,r.taskId FROM releases a JOIN runs r ON a.runId=r.id WHERE a.requestId=?`).get(requestId)
    if (prior) {
      if ((!mailId && prior.candidate !== (candidate ? JSON.stringify(candidate) : null)) ||
          prior.rollbackId !== rollbackId || (expectedId !== undefined && prior.expectedId !== expectedId) ||
          prior.taskId !== taskId || prior.runId !== runId || prior.revision !== revision ||
          prior.repairTransferId !== repairTransferId || prior.gitPlan !== (plan ? JSON.stringify(plan) : null)) throw Error('此请求已用于另一版本')
      return prior.id
    }
    if (!versions(taskId).some(r => r.id === runId && r.revision === revision)) throw Error('请选择本工作台项目下未退回的正式代码交付')
    const selected = rollbackId ? undefined : candidateFor?.(taskId,runId)
    if (selected) {
      const head = releaseHead(project!)
      if (mailId) candidate = { id:selected.revision.root, head }
      else if (!candidate?.target || expectedId === undefined) throw Error('请先核对整体候选及当前服务。')
      if (candidate.id !== selected.revision.root || candidate.head !== head) throw Error('整体候选或正式基线已变化，请重新打开上线比较。')
    } else if (candidate) throw Error('所选交付与整体候选不符。')
    const expected = expectedId === undefined ? running()?.releaseId ?? null : expectedId
    const rollback = checkSelection(runId,expected,rollbackId)
    if (db.prepare(`SELECT id FROM releases WHERE revision=? AND ${pending}`).get(revision)) throw Error('此版本已在发布队列中')
    if (repairTransferId !== null) {
      const transfer = owner.get(taskId)
      if (!transfer?.agentId || transfer.id !== repairTransferId) throw Error('负责人已变更，请重新确认冲突处理人')
      if (db.prepare('SELECT acceptedAt FROM tasks WHERE id=?').get(taskId)?.acceptedAt) throw Error('已验收的工作不能启动冲突补充')
    }
    const id = crypto.randomUUID()
    const message = rollback
      ? `回退已排队：从 ${rollback.from.slice(0,12)} 到 ${rollback.version.slice(0,12)}，等待核实软件和工作数据。`
      : `工作 #${taskId} 的版本 ${revision.slice(0, 8)} 已排队，等待空闲后合并、测试并上线。`
        + (repairTransferId ? '文本冲突时由负责人在副本处理，新版本需另行确认上线。' : '')
    db.prepare(`INSERT INTO releases (id,requestId,runId,revision,mailId,status,message,updatedAt,repairTransferId,gitPlan,expectedId,rollbackId,candidate)
      VALUES (?,?,?,?,?,'queued',?,?,?,?,?,?,?)`).run(id,requestId,runId,revision,mailId ?? null,message,new Date().toISOString(),
        repairTransferId,plan ? JSON.stringify(plan) : null,expected,rollbackId,candidate ? JSON.stringify(candidate) : null)
    note(id, message + (plan ? ` 上线成功后由${plan.steward}负责推送至 ${plan.repo} 的 ${plan.branch} 分支（公开）。` : ''))
    return id
  }
  // A release command is a direct user action, never a tool inferred from an
  // agent's text. It cannot be delegated via consultation, webhook or workflow.
  function direct(mail: Mail) {
    if (mail.fromId !== null || mail.runId !== null || mail.status !== 'queued') return false
    const command = addressedRelease(mail.question)
    if (!command) return false
    const { taskId, prefix } = command
    const transfer = owner.get(taskId)
    if (transfer?.agentId !== mail.agentId) throw Error('请向这项工作的当前负责人发送上线指令，或从成果页选择版本')
    const matches = versions(taskId).filter(r => !prefix || String(r.revision).startsWith(prefix))
    if (!matches.length || (prefix && new Set(matches.map(r => r.revision)).size !== 1)) throw Error('找不到唯一可发布版本，请从工作成果中选择')
    const target = matches[0]
    enqueue(taskId, String(target.id), String(target.revision), 'mail:' + mail.id, mail.id, command.repair ? Number(transfer.id) : null)
    return true
  }
  function next() {
    return db.prepare(`SELECT a.*,r.taskId FROM releases a JOIN runs r ON a.runId=r.id WHERE a.status='queued' ORDER BY a.rowid LIMIT 1`).get()
  }
  return { forTask, enqueue, submit, direct, next, update, versions, running, checkSelection }
}

function practiceBusy(dir: string) {
  const file = join(dir, 'practice/board.sqlite')
  if (!existsSync(file)) return false
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    for (const name of ['runs','mail','pending_rounds']) {
      if (db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name) &&
        db.prepare(`SELECT 1 FROM ${name}` + (name === 'pending_rounds' ? '' : " WHERE status IN ('running','queued')")).get()) return true
    }
    return false
  } finally { db.close() }
}

export function mountReleases(app: Express, db: DatabaseSync, dir: string, transaction: <T>(write: () => T) => T,
  busy: () => boolean, maintenance: () => boolean, pause: (value: boolean) => void,
  repair: (taskId: number, source: string, transferId: number, prior: Revision, paths: string[]) => { name: string; start: () => void },
  servicePort: () => number) {
  const project = dir === resolve('.switchboard') && process.env.SWITCHBOARD_PRACTICE !== '1' && process.env.SWITCHBOARD_LAB !== '1'
    ? realpathSync.native(process.cwd()) : undefined
  const target = () => {
    if (!project) return
    const result = gitTarget(db,dir)
    if (!result && existsSync(join(dir,'release-git.json'))) throw Error('发布维护人已不在职，请更新宿主配置。')
    return result
  }
  const candidateFor = (taskId: number, runId: string) => releaseCandidate(db,taskId,runId)
  const store = releaseStore(db, project,target,candidateFor)
  app.get('/api/tasks/:id/release-preview/:run', async (req,res) => {
    const id = Number(req.params.id), run = req.params.run
    if (!project || !store.versions(id).some(r => r.id === run)) throw Error('请选择可上线的交付')
    const selected = candidateFor(id,run)
    if (!selected) throw Error('请选择整体候选交付')
    res.json(await previewCandidate(project,dir,selected.revision))
  })
  app.post('/api/tasks/:id/release', (req, res) => {
    const { runId, revision, requestId, repairTransferId, issue, tag, expectedId, candidate } = req.body ?? {}
    if (typeof requestId !== 'string' || !requestId.trim()) return res.status(400).send('请提供发布请求编号')
    const releaseId = transaction(() => store.submit(Number(req.params.id), runId, revision, 'user:' + requestId,
      { repairTransferId, issue, tag, expectedId, candidate }))
    res.status(202).json({ releaseId })
  })
  app.post('/api/tasks/:id/rollback', (req,res) => {
    const {runId,revision,requestId,expectedId,rollbackId} = req.body ?? {}
    if (![requestId,expectedId,rollbackId].every(value => typeof value === 'string' && value.trim())) return res.status(400).send('请指定回退请求、当前和目标上线记录')
    const releaseId = transaction(() => store.submit(Number(req.params.id),runId,revision,'user:' + requestId,{expectedId,rollbackId}))
    res.status(202).json({releaseId})
  })
  if (project) {
    if (!maintenance()) for (const { id } of db.prepare("SELECT id FROM releases WHERE status IN ('checking','switching')").all()) {
      store.update(String(id), 'failed', '发布进程中断，实际上线状态待核对，未自动重试。')
    }
    const queue = followupQueue(db, project, target, transaction)
    app.post('/api/releases/:id/retry-git', (req,res) => {
      transaction(() => queue.retry(req.params.id))
      res.status(202).json({ releaseId: req.params.id })
    })
    const occupied = db.prepare(`SELECT 1 FROM runs WHERE status='running' UNION ALL SELECT 1 FROM pending_rounds
      UNION ALL SELECT 1 FROM mail WHERE status='running' OR (status='queued' AND runId IS NOT NULL) LIMIT 1`)
    const unavailable = () => busy() || !!occupied.get() || practiceBusy(dir)
    let current: { id: string; ready: boolean; grant: (checked?: boolean) => void } | undefined
    function tick() {
      if (maintenance() || (current && !current.ready)) return
      if (queue.busy()) {
        void queue.pump().catch(err => console.error('Git 发布回执：',err))
        return
      }
      const next = store.next()
      if (!current && !next) return
      if (unavailable()) return
      if (current) return current.grant()
      const id = String(next!.id)
      const valid = () => store.versions(Number(next!.taskId)).some(r => r.id === next!.runId && r.revision === next!.revision)
      const selection: CandidateSelection | undefined = next!.candidate ? JSON.parse(String(next!.candidate)) : undefined
      function recheck() {
        const rollback = store.checkSelection(String(next!.runId),next!.expectedId as string | null,next!.rollbackId as string | null)
        const selected = rollback ? undefined : candidateFor(Number(next!.taskId),String(next!.runId))
        if (selected?.revision.root !== selection?.id || (selection && selection.head !== releaseHead(project!))) {
          throw Error('整体候选或正式基线已变化，请重新核对后上线。')
        }
        return { rollback, selected }
      }
      function failed(message: string) {
        transaction(() => store.update(id, 'failed', (next!.rollbackId ? '未回退：' : '未上线：') + message))
        current = undefined
      }
      try {
        if (!valid()) return failed('交付已失效或被退回。')
        const { rollback, selected } = recheck()
        const revision: Revision = selected?.revision ?? JSON.parse(String(db.prepare('SELECT data FROM revisions WHERE runId=?').get(next!.runId)!.data))
        const commit = db.prepare('SELECT deliveryCommit FROM runs WHERE id=?').get(next!.runId)?.deliveryCommit
        if (commit) revision.commit = String(commit)
        if (revision.tree !== next!.revision) return failed('交付与源码快照不一致。')
        store.update(id, 'checking', rollback ? '正在核实完整历史软件和工作数据兼容性。' : '正在三方合并，并在隔离副本中构建和测试。')
        const port = servicePort(), gateway = readGateway(dir)
        const work = join(project!, '.scratch/releases', id)
        mkdirSync(work, { recursive: true })
        const log = openSync(join(work, 'release.log'), 'a')
        const child = (() => {
          try { return fork(new URL('./release-worker.ts', import.meta.url), { detached: true, execArgv: [], stdio: ['ignore',log,log,'ipc'] }) }
          finally { closeSync(log) }
        })()
        const git: GitPlan | undefined = next!.gitPlan ? JSON.parse(String(next!.gitPlan)) : undefined
        const previous = store.running()
        const job: ReleaseJob = { id, git, rollback, candidate: selection && { ...selection, command:selected!.command },
          previousId:previous?.releaseId, previousVersion:previous?.version, taskId:Number(next!.taskId),
          revision:{ ...revision, patch:'' }, port, gateway, repair:!!next!.repairTransferId }
        current = { id, ready: false, grant(checked = false) {
          if (selection && !checked) {
            this.ready = false
            child.send('check')
            return
          }
          try {
            if (checked && (maintenance() || queue.busy() || unavailable())) {
              this.ready = true
              return
            }
            recheck()
            if (rollback && !verifySoftware(project!,rollback.from,runtime)) throw Error('原服务软件已变化，不能保证自动恢复。')
            if (git && !sameTarget(git,target())) throw Error('Git 发布目标或维护人已变更。')
          } catch (error) { child.disconnect(); return failed(String(error)) }
          if (!valid()) { child.disconnect(); return failed('切换前交付已失效或被退回。') }
          store.update(id, 'switching', rollback ? '已核对兼容性，正在回退并核验服务。' : '已通过隔离验证，正在备份、切换和核验服务。')
          // No await between the idle check and handing over the single writer.
          pause(true)
          child.send('switch', error => {
            if (error) { pause(false); return failed(error.message) }
            db.close()
            process.exit(0)
          })
        } }
        child.on('message', msg => {
          if (current?.id !== id) return
          if (msg === 'checked') return current.grant(true)
          if (msg === 'ready') {
            current.ready = true
            store.update(id, 'checking', '隔离验证通过，等待工作台空闲后切换。')
          } else if (typeof msg === 'string') failed(msg)
          else if (msg && typeof msg === 'object' && 'verification' in msg) {
            db.prepare('UPDATE releases SET verification=? WHERE id=?').run(JSON.stringify(msg.verification),id)
          } else if (msg && typeof msg === 'object' && 'conflict' in msg && Array.isArray(msg.conflict)) {
            const paths = msg.conflict
            const reason = '未上线，合并冲突：' + paths.join('、') + '。'
            try {
              const follow = transaction(() => {
                if (!valid()) throw Error('交付已失效或被退回。')
                const follow = next!.repairTransferId && 'prior' in msg
                  ? repair(Number(next!.taskId), String(next!.runId), Number(next!.repairTransferId), msg.prior as Revision, paths)
                  : undefined
                store.update(id, 'conflict', reason + (follow
                  ? '已交给' + follow.name + '在隔离副本处理，请查看本工作最新执行。新交付需另行确认上线。'
                  : '可在工作页重试时授权负责人处理文本冲突。'))
                return follow
              })
              current = undefined
              if (follow) follow.start()
            } catch (err) { failed(reason + '未能启动补充：' + String(err)) }
          }
        })
        child.once('error', err => { if (current?.id === id) failed(err.message) })
        child.once('exit', () => { if (current?.id === id) failed('发布进程提前退出，请检查发布日志。') })
        child.send(job)
      } catch (err) { failed(String(err)) }
    }
    setInterval(() => { try { tick() } catch (error) { console.error('发布调度：', error) } }, 1000).unref()
  }
  return store
}
