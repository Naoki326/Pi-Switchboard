import { fork } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { request } from 'node:https'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MergeConflict, prepareMerge } from './release-merge.ts'
import { openWorkspace } from './development.ts'
import { prepareIntegration } from './release-git.ts'
import { checkStage } from './release-check.ts'
import { saveSoftware } from './service-version.ts'
import type { Outcome, ReleaseJob } from './releases.ts'

// This process is started by the current server, never by the workspace. Keep
// the old updater loaded until a new single writer has passed probation.
const project = process.cwd()
const dir = resolve('.switchboard')
const dist = resolve('dist')
const board = join(dir, 'board.sqlite')
const describe = (error: unknown) => error instanceof Error ? error.message : String(error)

async function exclusive(action: () => Promise<void>) {
  const lock = new DatabaseSync(join(dir, 'writer.sqlite'), { timeout: 5000 })
  try { lock.exec('BEGIN EXCLUSIVE'); await action() }
  finally { lock.close() }
}

async function verifyBackup(source: string, copy: string) {
  for (const item of await readdir(source, { withFileTypes: true })) {
    if (item.name.startsWith('writer.sqlite')) continue
    const file = join(source, item.name), other = join(copy, item.name)
    if (item.isDirectory()) await verifyBackup(file, other)
    else if (!(await readFile(file)).equals(await readFile(other))) throw Error('备份内容不一致：' + item.name)
  }
}

function checkGateway() {
  // No credentials or data are sent. Check the local gateway's auth challenge
  // even when the machine's private CA isn't in Node's trust store.
  return new Promise<void>((ok, fail) => {
    const req = request({ host: '127.0.0.1', port: 443, servername: 'bs.pc', headers: { Host: 'bs.pc' },
      path: '/switchboard/', method: 'HEAD', rejectUnauthorized: false, agent: false, timeout: 5000 }, res => {
      res.resume()
      if (res.statusCode === 401) ok()
      else fail(Error('统一入口没有返回预期的登录保护'))
    })
    req.on('timeout', () => req.destroy(Error('网关超时'))).on('error', fail).end()
  })
}

async function verify(url: string, snapshot: string, gateway: boolean) {
  async function get(path: string, status = 200) {
    const res = await fetch(url + path, { signal: AbortSignal.timeout(10000), redirect: 'manual' })
    if (res.status !== status) throw Error(`${path} 状态异常：${res.status}`)
    return res
  }
  const desk = await (await get('/api/desk')).json()
  if (desk.lab !== false || desk.practice) throw Error('不是正式工作台')
  const before = new DatabaseSync(join(snapshot, 'board.sqlite'), { readOnly: true })
  const after = new DatabaseSync(board, { readOnly: true })
  try {
    for (const name of ['tasks','runs','agents','mail','revisions']) {
      const key = name === 'revisions' ? 'runId' : 'id'
      const ids = (db: DatabaseSync) => JSON.stringify(db.prepare(`SELECT ${key} FROM ${name} ORDER BY ${key}`).all())
      if (ids(before) !== ids(after)) throw Error('历史数据核对失败：' + name)
    }
  } finally { before.close(); after.close() }
  for (const item of await readdir(snapshot, { withFileTypes: true })) {
    if (item.name.startsWith('board.sqlite')) continue
    const a = join(snapshot,item.name), b = join(dir,item.name)
    if (item.isDirectory()) await verifyBackup(a,b)
    else if (!(await readFile(a)).equals(await readFile(b))) throw Error('配置变动：' + item.name)
  }
  const html = await (await get('/')).text()
  for (const name of ['app.js','app.css']) {
    if (!html.includes('./' + name) || !(await readFile(join(dist,name))).equals(Buffer.from(await (await get('/' + name)).arrayBuffer()))) {
      throw Error('入口资源不匹配：' + name)
    }
  }
  await get('/practice/',404); await get('/practice/api/desk',404)
  if (gateway) await checkGateway()
}

async function start(job: ReleaseJob, outcome: Outcome, snapshot?: string, integrate?: () => Promise<void>) {
  const server = fork('src/server.ts', [], { detached: true, execArgv: [], stdio: ['ignore','inherit','inherit','ipc'],
    env: { ...process.env, PORT: String(job.port), SWITCHBOARD_DIR: dir, SWITCHBOARD_RELEASE: job.id } })
  const exit = once(server, 'exit')
  const message = async () => {
    const [value] = await Promise.race([once(server,'message',{signal:AbortSignal.timeout(30000)}), exit.then(() => { throw Error('服务启动失败') })])
    return value
  }
  try {
    const url = await message()
    if (url !== 'http://127.0.0.1:' + job.port) throw Error('启动端口不匹配')
    if (snapshot) await verify(url, snapshot, job.port === 4317)
    await integrate?.()
    const ack = message()
    server.send(outcome)
    if (await ack !== 'committed') throw Error('没有收到切换回执')
    server.disconnect()
    server.unref()
  } catch (err) {
    if (server.connected) server.disconnect()
    // Never restore over a live writer. A candidate exits on lost IPC until
    // commit. After commit, a lost receipt must not undo new user data.
    if (server.pid) await exit
    throw err
  }
}

async function publish(job: ReleaseJob) {
  const work = resolve('.scratch/releases', job.id)
  const stage = join(work,'source')
  const backup = resolve('.scratch/backups', 'release-' + job.id)
  const snapshot = join(backup,'.switchboard')
  await mkdir(stage)
  const merge = await prepareMerge(project, dir, job.revision, stage).catch(async error => {
    if (!(error instanceof MergeConflict)) throw error
    if (!job.repair) {
      process.send!({ conflict: error.paths })
      return
    }
    // A fresh history root keeps the original delivery and its base immutable.
    const box = await openWorkspace(dir, job.id, project, undefined, error.draft)
    try {
      const prior = await box.snapshot()
      process.send!({ conflict: error.paths, prior })
    } finally { await box.close() }
  })
  if (!merge) return
  const integration = job.git && await prepareIntegration(project,work,merge.original,merge.merged,job,job.git)
  await checkStage(stage,work)
  const version = saveSoftware(project,merge.merged,join(work,'dist'))
  if (job.port === 4317) await checkGateway()
  const disconnected = once(process, 'disconnect')
  const order = once(process,'message')
  process.send!('ready')
  const [command] = await Promise.race([order, disconnected])
  if (command !== 'switch') return
  await disconnected
  let applied = false, moved = false, replaced = false, launched = false
  try {
    await exclusive(async () => {
      await mkdir(backup, { recursive: true })
      await cp(dir, snapshot, { recursive: true, filter: file => !file.startsWith(join(dir, 'writer.sqlite')) })
      await verifyBackup(dir, snapshot)
      const db = new DatabaseSync(join(snapshot,'board.sqlite'), { readOnly: true })
      try {
        if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') throw Error('业务备份校验失败')
        if (db.prepare("SELECT revision FROM releases WHERE id=? AND status='switching'").get(job.id)?.revision !== job.revision.tree) throw Error('发布授权已失效')
      } finally { db.close() }
      // Preserve the pre-merge state on disk as well as in the merge plan.
      for (const file of merge.files) {
        const from = join(project,file)
        try { await cp(from, join(backup,'source',file)) }
        catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
      }
      await writeFile(join(backup, 'files.json'), JSON.stringify(merge.files))
      await integration?.check()
      applied = true
      await merge.apply()
      await rename(dist,join(backup,'dist')); moved = true
      await rename(join(work,'dist'),dist); replaced = true
    })
    launched = true
    await start(job, { status:'succeeded', software: { version, previousId: job.previousId }, git: integration?.result, message: '已上线。构建、隔离浏览器、正式服务和数据核对通过。' +
      (job.port === 4317 ? '统一入口登录保护正常，未代登录。https://bs.pc/switchboard/' : '') +
      (integration ? ' 正式集成 ' + integration.result.commit.slice(0,12) + '，等待推送。' : '') }, snapshot, integration?.install)
  } catch (err) {
    console.error(err)
    await exclusive(async () => {
      await integration?.rollback()
      if (replaced) await rename(dist,join(work,'failed-dist'))
      if (moved) await rename(join(backup,'dist'),dist)
      if (applied) await merge.rollback()
      if (launched) {
        // During probation requests cannot write and scheduled work is paused.
        // Preserve failed startup migrations before restoring the verified DB.
        for (const file of await readdir(dir)) if (/^board\.sqlite(?:-journal|-shm|-wal)?$/.test(file)) {
          await rename(join(dir,file),join(work,'failed-' + file))
        }
        for (const file of await readdir(snapshot)) if (/^board\.sqlite(?:-journal|-shm|-wal)?$/.test(file)) {
          await cp(join(snapshot,file),join(dir,file))
        }
      }
    })
    await start(job, { status: applied ? 'rolled_back' : 'failed', message: (applied ? '已回滚：' : '未上线：') + describe(err) })
  }
}

if (process.send) process.once('message', (job: ReleaseJob) => {
  publish(job).catch(error => {
    console.error(error)
    if (process.connected) process.send!(describe(error))
    process.exitCode = 1
  }).finally(() => { if (process.connected) process.disconnect?.() })
})
