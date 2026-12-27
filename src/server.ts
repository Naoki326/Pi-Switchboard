import { existsSync, mkdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import express from 'express'
import type { Agent, Run } from './model.ts'
import { mountMail } from './mail.ts'
import { mountBoard, sharedContext } from './board.ts'
import { browse, projectRoot } from './project.ts'

const dir = resolve(process.env.SWITCHBOARD_DIR || '.switchboard')
mkdirSync(dir, { recursive: true })
Object.assign(process.env, {
  PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1',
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
`)

if (db.prepare('PRAGMA user_version').get()?.user_version === 0) {
  db.exec(`BEGIN;
    ALTER TABLE tasks ADD COLUMN acceptedAt TEXT;
    ALTER TABLE runs ADD COLUMN question TEXT;
    PRAGMA user_version = 1;
    COMMIT;`)
}

if (db.prepare('PRAGMA user_version').get()?.user_version === 1) {
  db.exec(`BEGIN;
    CREATE TABLE projects(id INTEGER PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE) STRICT;
    CREATE TABLE agents(id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL,
      provider TEXT NOT NULL, model TEXT NOT NULL) STRICT;
    ALTER TABLE tasks ADD COLUMN projectId INTEGER REFERENCES projects;
    ALTER TABLE tasks ADD COLUMN agentId INTEGER REFERENCES agents;
    ALTER TABLE tasks ADD COLUMN context TEXT NOT NULL DEFAULT '';
    ALTER TABLE tasks ADD COLUMN criteria TEXT NOT NULL DEFAULT '';
    ALTER TABLE tasks ADD COLUMN priority TEXT NOT NULL DEFAULT '普通';
    PRAGMA user_version = 2;
    COMMIT;`)
}

if (db.prepare('PRAGMA user_version').get()?.user_version === 2) {
  db.exec(`BEGIN;
    ALTER TABLE runs ADD COLUMN agentId INTEGER REFERENCES agents;
    ALTER TABLE runs ADD COLUMN role TEXT;
    ALTER TABLE runs ADD COLUMN provider TEXT;
    ALTER TABLE runs ADD COLUMN model TEXT;
    ALTER TABLE runs ADD COLUMN cwd TEXT;
    ALTER TABLE runs ADD COLUMN lastActivity TEXT;
    CREATE TABLE activity (
      id INTEGER PRIMARY KEY, runId TEXT NOT NULL REFERENCES runs, tool TEXT NOT NULL, path TEXT NOT NULL,
      detail TEXT NOT NULL, result TEXT NOT NULL DEFAULT '', failed INTEGER NOT NULL DEFAULT 0,
      startedAt TEXT NOT NULL, endedAt TEXT
    ) STRICT;
    CREATE INDEX activity_run ON activity(runId);
    PRAGMA user_version = 3;
    COMMIT;`)
}

if (db.prepare('PRAGMA user_version').get()?.user_version === 3) {
  db.exec(`BEGIN;
    ALTER TABLE tasks ADD COLUMN acceptedRunId TEXT REFERENCES runs;
    ALTER TABLE runs ADD COLUMN sourceRunId TEXT REFERENCES runs;
    PRAGMA user_version = 4;
    COMMIT;`)
}

db.prepare("UPDATE runs SET status = 'interrupted', endedAt = ? WHERE status = 'running'")
  .run(new Date().toISOString())

const active = new Map<string, AbortController>()

async function execute(id: string, prompt: string, agent: Agent, cwd: string) {
  const controller = new AbortController()
  active.set(id, controller)
  let status: Run['status']
  let error = null
  try {
    const { investigate } = await import('./pi.ts')
    status = await investigate({ db, dir, id, prompt, agent, cwd, signal: controller.signal })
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
const board = mountBoard(app, db)
const mail = mountMail(app, db, dir)
app.get('/api/folders', (req, res) => {
  res.json(browse(String(req.query.path ?? '')))
})
app.post('/api/projects', (req, res) => {
  const path = projectRoot(String(req.body?.path ?? '').trim())
  const project = db.prepare(`INSERT INTO projects(name,path) VALUES (?,?)
    ON CONFLICT(path) DO UPDATE SET path=excluded.path RETURNING *`).get(basename(path) || path, path)
  res.status(201).json(project)
})
app.get('/api/models', async (_, res) => {
  const { catalog } = await import('./catalog.ts')
  res.json(await catalog())
})
app.post(['/api/agents', '/api/agents/:id'], (req, res) => {
  const { name, role, provider, model } = req.body ?? {}
  if (![name, role, provider, model].every(s => typeof s === 'string' && s.trim())) {
    return res.status(400).send('请填写名称、职责并选择模型')
  }
  const fields = [name.trim(), role.trim(), provider, model]
  const agent = req.params.id
    ? db.prepare('UPDATE agents SET name=?, role=?, provider=?, model=? WHERE id=? RETURNING *')
        .get(...fields, String(req.params.id))
    : db.prepare('INSERT INTO agents(name,role,provider,model) VALUES (?,?,?,?) RETURNING *').get(...fields)
  if (!agent) return res.sendStatus(404)
  res.json(agent)
})

function listTasks(summary: boolean) {
  const tasks = db.prepare('SELECT * FROM tasks ORDER BY id DESC').all()
  const fields = summary
    ? 'id, taskId, executor, agentId, replyTo, consultants, collaborate, status, startedAt, endedAt, question, sourceRunId, role, provider, model, cwd, sessionId, error, lastActivity, substr(output,1,160) AS output'
    : '*'
  const history = db.prepare(`SELECT ${fields} FROM runs WHERE taskId = ? ORDER BY rowid DESC`)
  return tasks.map(task => {
    const runs = history.all(task.id).map(({ file, requestId, consultants, collaborate, ...run }) => ({
      ...run, consultants: JSON.parse(String(consultants)), collaborate: !!collaborate,
      ...summary ? {} : { available: typeof file === 'string' && existsSync(file) },
    }))
    return { ...task, board: board(Number(task.id)), runs }
  })
}
app.get('/api/tasks', (_, res) => res.json(listTasks(false)))
app.get('/api/desk', (_, res) => {
  res.json({
    lab: process.env.SWITCHBOARD_LAB === '1',
    tasks: listTasks(true),
    projects: db.prepare('SELECT * FROM projects ORDER BY id DESC').all(),
    agents: db.prepare('SELECT * FROM agents ORDER BY id').all(),
  })
})
app.post('/api/tasks', (req, res) => {
  const goal = req.body?.goal
  if (typeof goal !== 'string' || !goal.trim()) return res.status(400).send('请填写工作目标')
  const { projectId = null, agentId = null, context = '', criteria = '', priority = '普通' } = req.body
  if (typeof context !== 'string' || typeof criteria !== 'string' || !['普通','高','低'].includes(priority)) {
    return res.status(400).send('请检查任务信息')
  }
  const record = db.prepare(`INSERT INTO tasks(goal,creator,owner,createdAt,projectId,agentId,context,criteria,priority)
    VALUES (?, '我', '我', ?, ?, ?, ?, ?, ?)`)
    .run(goal.trim(), new Date().toISOString(), projectId, agentId, context.trim(), criteria.trim(), priority)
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
app.post('/api/tasks/:id/project', (req, res) => {
  const id = req.body?.projectId
  if (!db.prepare('SELECT id FROM projects WHERE id=?').get(id ?? null)) return res.status(400).send('请选择项目')
  const { changes } = db.prepare('UPDATE tasks SET projectId=? WHERE id=? AND projectId IS NULL')
    .run(id, req.params.id)
  if (!changes) return res.status(409).send('任务已关联目录，请刷新')
  res.json({ projectId: id })
})
app.post('/api/tasks/:id/accept', (req, res) => {
  const runId = req.body?.runId
  const task = db.prepare('SELECT acceptedAt, acceptedRunId FROM tasks WHERE id=?').get(req.params.id)
  if (!task) return res.sendStatus(404)
  if (task.acceptedAt) {
    if (task.acceptedRunId === runId) return res.json(task)
    return res.status(409).send('该任务已验收，不能更换成果')
  }
  const record = db.prepare(`UPDATE tasks SET acceptedAt=?, acceptedRunId=?
    WHERE id=? AND EXISTS (SELECT 1 FROM runs WHERE taskId=tasks.id AND id=? AND status='succeeded')
    RETURNING acceptedAt, acceptedRunId`).get(new Date().toISOString(), runId ?? null, req.params.id, runId ?? null)
  if (!record) return res.status(400).send('请选择本任务成功交付的成果')
  res.json(record)
})
app.post('/api/tasks/:id/runs', (req, res) => {
  const task = db.prepare(`SELECT tasks.*, projects.path FROM tasks
    LEFT JOIN projects ON tasks.projectId = projects.id WHERE tasks.id = ?`).get(req.params.id)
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
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(req.body.agentId ?? null)
  if (!agent) return res.status(400).send('请选择执行者')
  if (typeof task.path !== 'string') return res.status(400).send('请先指定工作目录')
  const cwd = projectRoot(task.path)
  if (cwd !== task.path) return res.status(409).send('项目目录指向已变化，请核对路径')
  let prompt = ['工作目标：' + task.goal, '背景：' + task.context, '验收要求：' + task.criteria].join('\n')
  const source = question ? req.body.sourceRunId ?? null : null
  if (question) {
    const prior = db.prepare(`SELECT output FROM runs WHERE taskId=? AND id=? AND status='succeeded'`)
      .get(task.id, source)
    if (!prior) return res.status(400).send('请选择本任务的原成果')
    prompt += '\n已有成果：' + prior.output + '\n补充要求：' + question
  }
  prompt += sharedContext(board(Number(task.id)))
  const id = crypto.randomUUID()
  db.prepare(`INSERT INTO runs(id, taskId, requestId, executor, startedAt, status, question,
      agentId, role, provider, model, cwd, sourceRunId)
    VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, task.id, requestId, agent.name, new Date().toISOString(), question,
      agent.id, agent.role, agent.provider, agent.model, cwd, source)
  void execute(id, prompt, agent as unknown as Agent, cwd)
  res.status(201).json({ id })
})
app.get('/api/runs/:id/report', (req, res) => {
  const run = db.prepare('SELECT output, evidence, file FROM runs WHERE id=?').get(req.params.id)
  if (!run) return res.sendStatus(404)
  res.json({
    output: run.output, evidence: run.evidence, available: typeof run.file === 'string' && existsSync(run.file),
    events: db.prepare('SELECT * FROM activity WHERE runId=? ORDER BY id').all(req.params.id),
  })
})
app.post('/api/runs/:id/stop', (req, res) => {
  const controller = active.get(req.params.id)
  controller?.abort()
  res.json({ requested: !!controller })
})
app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(400).type('text').send(error.message)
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
