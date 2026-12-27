import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import express from 'express'
import type { Task } from './model.ts'

const dir = resolve(process.env.SWITCHBOARD_DIR || '.switchboard')
mkdirSync(dir, { recursive: true })
const db = new DatabaseSync(join(dir, 'board.sqlite'))
db.exec(`
  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY, goal TEXT NOT NULL, creator TEXT NOT NULL,
    owner TEXT NOT NULL, createdAt TEXT NOT NULL, archivedAt TEXT
  ) STRICT;
`)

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
  for (const task of tasks) task.runs = []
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
