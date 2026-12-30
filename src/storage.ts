import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import type { Express } from 'express'
import { gitTarget } from './release-followup.ts'
import { day, inventory, removeCandidate, type Retention } from './storage-inventory.ts'
import { historyPath } from './versions.ts'

const disabled: Retention = { backupDays: null, failedDays: null }
function retention(value: unknown): Retention {
  if (!value || typeof value !== 'object' || Object.keys(value).some(k => !Object.hasOwn(disabled,k))) throw Error('请指定备份和失败副本保留天数')
  const { backupDays, failedDays } = value as Retention
  for (const days of [backupDays,failedDays]) {
    if (days !== null && (!Number.isSafeInteger(days) || days < 0)) throw Error('保留天数须为非负整数，留空表示不清理')
  }
  return { backupDays, failedDays }
}

// Only pack loose objects under recorded private roots. No gc, expiry,
// branch deletion, history rewriting or traversal of the public repository.
export async function packHistory(db: DatabaseSync, dir: string, idle: () => boolean) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '', GIT_NO_LAZY_FETCH: '1' })
  for (const { root } of db.prepare("SELECT DISTINCT json_extract(data,'$.root') root FROM revisions").all()) {
    if (!idle()) return
    const cwd = await historyPath(dir,String(root))
    for (const name of ['objects','refs']) {
      if (realpathSync.native(join(cwd,name)) !== join(cwd,name)) throw Error('历史库路径异常')
    }
    await promisify(execFile)('git', ['--git-dir=.', '-c','core.hooksPath=' + join(cwd,'HEAD'),'-c','pack.threads=1','repack','-q','-d'],
      { cwd, env, windowsHide: true })
  }
}

type Report = {
  at: string; backups: number; development: number; releases: number; protectedBackups: number
  reclaimable: number; items: number; backupItems: number; removed: number; error?: string
  change?: { backups: number; development: number; releases: number }
}
type State = { initial: number; policy: Retention; report: Report | null; fingerprint: string; lastSweep: number }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function storageService(db: DatabaseSync, project: string, steward: () => string, clock = Date.now) {
  db.exec('CREATE TABLE IF NOT EXISTS storage_maintenance (id INTEGER PRIMARY KEY, data TEXT NOT NULL) STRICT')
  const saved = db.prepare('SELECT data FROM storage_maintenance WHERE id=1').get()
  const state: State = saved ? JSON.parse(String(saved.data)) : {
    initial: Number(db.prepare('SELECT max(rowid) AS last FROM releases').get()?.last ?? 0),
    policy: disabled, report: null, fingerprint: '', lastSweep: clock(),
  }
  function save(change: Partial<State>) {
    db.prepare('INSERT OR REPLACE INTO storage_maintenance VALUES (1,?)').run(JSON.stringify({ ...state, ...change }))
    Object.assign(state, change)
  }
  if (!saved) save({})
  let busy = false
  const status = () => ({ steward: steward(), policy: state.policy, report: state.report, busy })
  const publishing = () => !!db.prepare("SELECT 1 FROM releases WHERE status IN ('switching','checking')").get()
  async function run(action: 'scan' | 'clean' | 'policy' | 'daily', input?: unknown, idle = () => true) {
    if (busy || publishing()) throw Error('正在巡检或发布，请稍后重试')
    const previous = state.report
    if (action === 'clean' && (!previous || previous.error || !state.fingerprint || input !== previous.at)) throw Error('预览已变化，请重新扫描')
    const policy = action === 'policy' ? retention(input) : state.policy
    busy = true
    let removed = 0
    try {
      const now = clock()
      let warning: string | undefined
      if (action === 'daily') {
        try { await packHistory(db,join(project,'.switchboard'),idle) }
        catch { warning = '部分开发历史未压缩，请核对私有历史库。' }
      }
      const { totals, candidates } = await inventory(db, project, policy, state.initial, now)
      if (action === 'clean' && digest(candidates) !== state.fingerprint) throw Error('回收范围已变化，请重新扫描')
      const backup = (item: { key: string }) => item.key.startsWith(join('.scratch','backups'))
      const remaining = []
      for (const item of candidates) {
        if (action !== 'clean' && !(action === 'daily' && !item.manual)) { remaining.push(item); continue }
        if (publishing()) throw Error('发布期间已停止清理')
        await removeCandidate(project,item)
        removed += item.bytes
        if (backup(item)) totals.backups -= item.bytes
        else totals.releases -= item.bytes
      }
      const at = new Date(Math.max(clock(), previous ? Date.parse(previous.at) + 1 : 0)).toISOString()
      const change = previous && !previous.error ? { backups: totals.backups - previous.backups,
        development: totals.development - previous.development, releases: totals.releases - previous.releases } : undefined
      const report = { ...totals, at, change, error: warning, items: remaining.length, backupItems: remaining.filter(backup).length, removed,
        reclaimable: remaining.reduce((total,c) => total + c.bytes,0) }
      save({ policy, report, fingerprint: digest(remaining), lastSweep: action === 'daily' ? now : state.lastSweep })
    } catch (error) {
      const reason = error instanceof Error && error.message === '回收范围已变化，请重新扫描' ? error.message :
        '存储操作未完成，请核对目录和权限后重新扫描。已回收 ' + removed + ' 字节。'
      save({ lastSweep: action === 'daily' ? clock() : state.lastSweep, fingerprint: '', report: { ...previous ?? { backups:0,development:0,releases:0,protectedBackups:0 },
        at: new Date(clock()).toISOString(), items: 0, backupItems: 0, reclaimable: 0, removed, error: reason } })
      throw Error(reason)
    } finally { busy = false }
    return status()
  }
  return { status, run, busy: () => busy, due: () => clock() - state.lastSweep >= day }
}

export function mountStorage(app: Express, db: DatabaseSync, dir: string, idle: () => boolean) {
  if (dir !== resolve('.switchboard') || process.env.SWITCHBOARD_PRACTICE === '1' || process.env.SWITCHBOARD_LAB === '1') return
  function steward() {
    try { return gitTarget(db,dir) } catch { return undefined }
  }
  const service = storageService(db, realpathSync.native(process.cwd()), () => steward()?.steward ?? '未指定')
  app.get('/api/storage', (_,res) => res.json(service.status()))
  app.post('/api/storage/scan', async (_,res) => res.json(await service.run('scan')))
  app.post('/api/storage/policy', async (req,res) => res.json(await service.run('policy',req.body)))
  app.post('/api/storage/clean', async (req,res) => res.json(await service.run('clean',req.body?.at)))
  // Only the live single writer schedules maintenance. A probationary server
  // and a practice instance must never run it during backup or handoff.
  const free = () => idle() && !db.prepare(`SELECT 1 FROM releases WHERE status IN ('queued','checking','switching')
    OR json_extract(git,'$.state') IN ('pending','running') UNION ALL SELECT 1 FROM pending_rounds LIMIT 1`).get()
  setInterval(() => {
    if (service.due() && !service.busy() && free()) {
      void service.run('daily',undefined,free).catch(error => console.error('存储巡检：',error.message))
    }
  }, 60_000).unref()
  return { ...service, steward }
}
