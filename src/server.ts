import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import express from 'express'
import type { Task, Run } from './model.ts'

const dir = resolve(process.env.SWITCHBOARD_DIR || '.switchboard')
mkdirSync(dir, { recursive: true })
Object.assign(process.env, {
  PI_CODING_AGENT_DIR: join(dir, 'agent'), PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1',
  HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
})
const writer = new DatabaseSync(join(dir, 'writer.sqlite'))
try {
  writer.exec('BEGIN EXCLUSIVE')
} catch (e) {
  if (e instanceof Error && 'errcode' in e && e.errcode === 5) {
    console.error('该工作区已由另一个 Switchboard 服务管理', dir)
    process.exit(1)
  }
  throw e
}
process.on('exit', () => writer.close())
const db = new DatabaseSync(join(dir, 'board.sqlite'))
db.exec(`
  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY, goal TEXT NOT NULL, creator TEXT NOT NULL,
    owner TEXT NOT NULL, createdAt TEXT NOT NULL, archivedAt TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY, taskId INTEGER NOT NULL REFERENCES tasks, requestId TEXT NOT NULL,
    executor TEXT NOT NULL, startedAt TEXT NOT NULL, endedAt TEXT, sessionId TEXT, file TEXT,
    status TEXT NOT NULL, output TEXT NOT NULL DEFAULT '', evidence TEXT NOT NULL DEFAULT '',
    error TEXT, UNIQUE(taskId, requestId)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS calls (runId TEXT NOT NULL REFERENCES runs, input TEXT NOT NULL) STRICT;
`)

if (db.prepare('PRAGMA user_version').get()?.user_version === 0) {
  db.exec(`BEGIN;
    ALTER TABLE tasks ADD COLUMN acceptedAt TEXT;
    ALTER TABLE runs ADD COLUMN question TEXT;
    PRAGMA user_version = 1;
    COMMIT;`)
}

db.prepare("UPDATE runs SET status = 'interrupted', endedAt = ? WHERE status = 'running'")
  .run(new Date().toISOString())

const active = new Map<string, AbortController>()

async function execute(id: string, prompt: string, question: string | null) {
  const controller = new AbortController()
  active.set(id, controller)
  let status: Run['status']
  let error = null
  try {
    const { investigate } = await import('./pi.ts')
    status = await investigate({ db, dir, id, prompt, question, signal: controller.signal })
  } catch (e) {
    status = 'failed'
    error = e instanceof Error ? e.message : String(e)
  } finally {
    active.delete(id)
  }
  db.prepare('UPDATE runs SET status = ?, endedAt = ?, error = ? WHERE id = ?')
    .run(status, new Date().toISOString(), error, id)
}

const app = express()
app.use((req, res, next) => {
  const host = '127.0.0.1:' + req.socket.localPort
  if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host)) {
    res.sendStatus(403)
    return
  }
  res.set('Cache-Control', 'no-store')
  next()
})
app.use(express.json())
app.get('/api/tasks', (_, res) => {
  const tasks = db.prepare('SELECT * FROM tasks ORDER BY id DESC').all() as unknown as Task[]
  const history = db.prepare('SELECT * FROM runs WHERE taskId = ? ORDER BY rowid DESC')
  for (const task of tasks) {
    task.runs = history.all(task.id).map(({ file, requestId, ...run }) => ({
      ...run, available: typeof file === 'string' && existsSync(file),
    })) as Run[]
  }
  res.json(tasks)
})
app.post('/api/tasks', (req, res) => {
  const goal = req.body?.goal
  if (typeof goal !== 'string' || !goal.trim()) return res.status(400).send('请填写工作目标')
  const record = db.prepare('INSERT INTO tasks(goal,creator,owner,createdAt) VALUES (?,?,?,?)')
    .run(goal.trim(), '我', '我', new Date().toISOString())
  res.status(201).json({ id: record.lastInsertRowid })
})
app.post('/api/tasks/:id/archive', (req, res) => {
  const archived = req.body?.archived
  if (typeof archived !== 'boolean') return res.sendStatus(400)
  const { changes } = db.prepare('UPDATE tasks SET archivedAt = CASE WHEN ? THEN coalesce(archivedAt, ?) END WHERE id = ?')
    .run(Number(archived), new Date().toISOString(), req.params.id)
  if (!changes) return res.sendStatus(404)
  res.json({ archived })
})
app.post('/api/tasks/:id/accept', (req, res) => {
  const record = db.prepare(`UPDATE tasks SET acceptedAt = coalesce(acceptedAt, ?)
    WHERE id = ? RETURNING acceptedAt`).get(new Date().toISOString(), req.params.id)
  if (!record) return res.sendStatus(404)
  res.json(record)
})
app.post('/api/tasks/:id/runs', (req, res) => {
  const task = db.prepare('SELECT id, goal, acceptedAt FROM tasks WHERE id = ?').get(req.params.id)
  if (!task) return res.sendStatus(404)
  const requestId = req.body?.requestId
  if (typeof requestId !== 'string' || !requestId) return res.sendStatus(400)
  const previous = db.prepare('SELECT id FROM runs WHERE taskId = ? AND requestId = ?')
    .get(task.id, requestId)
  if (previous) return res.json(previous)
  if (task.acceptedAt) return res.status(409).send('该任务已验收')
  const question = req.body.question ?? null
  if (question !== null && (typeof question !== 'string' || !question.trim())) {
    return res.status(400).send('请填写补充要求')
  }
  let prompt = '工作目标：' + task.goal
  if (question) {
    const prior = db.prepare(`SELECT output FROM runs WHERE taskId = ? AND status = 'succeeded'
      ORDER BY rowid DESC LIMIT 1`).get(task.id)
    if (prior) prompt += '\n已有成果：' + prior.output
    prompt += '\n补充要求：' + question
  }
  const id = crypto.randomUUID()
  db.prepare(`INSERT INTO runs(id, taskId, requestId, executor, startedAt, status, question)
    VALUES (?, ?, ?, 'Architect', ?, 'running', ?)`)
    .run(id, task.id, requestId, new Date().toISOString(), question)
  void execute(id, prompt, question)
  res.status(201).json({ id })
})
app.post('/api/runs/:id/stop', (req, res) => {
  const controller = active.get(req.params.id)
  controller?.abort()
  res.json({ requested: !!controller })
})
app.use(express.static('dist'))
const server = app.listen(Number(process.env.PORT ?? 4317), '127.0.0.1', () => {
  const address = server.address()
  if (address && typeof address === 'object') {
    const url = 'http://127.0.0.1:' + address.port
    console.log(url, dir)
    process.send?.(url)
  }
})
process.on('disconnect', () => process.exit())
