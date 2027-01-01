import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { GitRelease } from './model.ts'
import type { GitPlan } from './release-git.ts'
import { releaseRootMatches } from './project-resources.ts'
import { publishRemote } from './release-remote.ts'

// Only a host-owned binding enables public operations. Neither a delivery, an
// agent profile nor a chat message supplies a repository, branch or credential.
export function gitTarget(db: DatabaseSync, dir: string) {
  const path = join(dir, 'release-git.json')
  if (!existsSync(path)) return
  const { repo, branch, stewardId } = JSON.parse(readFileSync(path, 'utf8'))
  if (repo !== 'Naoki326/Pi-Switchboard' || branch !== 'master' || !Number.isSafeInteger(stewardId)) {
    throw Error('请核对宿主发布仓库、分支和维护人配置。')
  }
  const agent = db.prepare('SELECT name FROM active_agents WHERE id=?').get(stewardId)
  if (!agent) return
  return { repo, branch, stewardId, steward: String(agent.name) } satisfies GitPlan
}

export function releasePlan(target: GitPlan | undefined, issue?: number, tag?: string) {
  if (issue !== undefined && (!Number.isSafeInteger(issue) || issue < 1)) throw Error('请指定正整数 GitHub Issue 编号')
  if (tag !== undefined && (typeof tag !== 'string' || !/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag))) throw Error('请指定 vX.Y.Z 版本标签')
  if (!target && (issue !== undefined || tag !== undefined)) throw Error('宿主未绑定 Git 发布目标')
  return target && { ...target, issue, tag }
}

export function sameTarget(saved: GitPlan, target?: GitPlan) {
  return saved.repo === target?.repo && saved.branch === target.branch && saved.stewardId === target.stewardId
}

export function followupQueue(db: DatabaseSync, project: string, target: () => GitPlan | undefined,
  transaction: <T>(fn: () => T) => T, publish = publishRemote) {
  const find = db.prepare(`SELECT a.id,a.git,a.gitPlan,r.taskId,a.mailId,a.runId FROM releases a JOIN runs r ON r.id=a.runId
    WHERE a.status='succeeded' AND a.git IS NOT NULL AND a.id=?`)
  const next = db.prepare(`SELECT id FROM releases WHERE status='succeeded' AND json_extract(git,'$.state')='pending' ORDER BY rowid LIMIT 1`)
  const update = db.prepare('UPDATE releases SET git=?,updatedAt=? WHERE id=?')
  function save(id: string, job: GitRelease) { update.run(JSON.stringify(job),new Date().toISOString(),id) }
  // An interrupted operation may already have reached GitHub: reconcile on
  // explicit retry rather than treating service restart as new authorisation.
  db.exec(`UPDATE releases SET git=json_set(git,'$.state','failed','$.message','上次操作中断，请重试以核对远端状态。')
    WHERE status='succeeded' AND json_extract(git,'$.state')='running'`)
  let running = false
  function retry(id: string) {
    const row = find.get(id)
    const job: GitRelease | undefined = row && JSON.parse(String(row.git))
    if (!job || job.state !== 'failed') throw Error('仅可重试已上线且后续操作失败的发布')
    save(id,{ ...job, state: 'pending', message: '等待重新核对远端。' })
  }
  async function pump() {
    if (running) return
    const queued = next.get()
    if (!queued) return
    const id = String(queued.id), row = find.get(id)!
    const plan: GitPlan = JSON.parse(String(row.gitPlan))
    const job: GitRelease = JSON.parse(String(row.git))
    job.state = 'running'
    job.message = '正在核对远端并处理发布后续。'
    save(id,job)
    running = true
    try {
      try {
        if (!releaseRootMatches(db, String(row.runId), project)) throw Error('发布资源已变更，未继续推送。')
        if (!sameTarget(plan,target())) throw Error('发布目标或维护人已变更，未继续操作。')
        job.message = await publish(project,{ ...job, taskId: Number(row.taskId) }, () => {
          job.pushed = true
          job.message = '已推送，正在处理关联事项。'
          save(id,job)
        })
        job.state = 'pushed'
      } catch (error) {
        job.state = 'failed'
        job.message = error instanceof Error ? error.message : '远端操作失败，请核对后重试。'
      }
      transaction(() => {
        save(id,job)
        const text = `已上线 · ${job.commit.slice(0,12)} · ${job.pushed ? '已推送' : '尚未确认推送'}。${job.message}`
        db.prepare(`INSERT INTO board(taskId,runId,kind,author,agentId,text,createdAt)
          SELECT ?,runId,'note',?,?,?,? FROM releases WHERE id=?`).run(row.taskId,job.steward + ' · 发布服务',plan.stewardId,text,new Date().toISOString(),id)
        if (row.mailId) db.prepare('UPDATE mail SET answer=? WHERE id=?').run(text,row.mailId)
      })
    } finally { running = false }
  }
  return { retry, pump, busy: () => running || !!next.get() }
}
