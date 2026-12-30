import { existsSync, mkdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import express from 'express'
import type { Agent, Run } from './model.ts'
import { post, type Collaboration } from './coordination.ts'
import { taskTeam } from './team.ts'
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

function transaction<T>(write: () => T) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const value = write()
    db.exec('COMMIT')
    return value
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

interface Job {
  id: string
  prompt: string
  agent: Agent
  cwd: string | null
  team?: Collaboration
  review?: string
}

async function execute({ id, prompt, agent, cwd, team, review }: Job, parent?: AbortSignal) {
  const controller = new AbortController()
  active.set(id, controller)
  const signal = parent ? AbortSignal.any([controller.signal, parent]) : controller.signal
  let status: Run['status']
  let error = null
  try {
    const { investigate } = await import('./pi.ts')
    status = await investigate({ db, dir, id, prompt, agent, cwd, team, signal })
  } catch (e) {
    status = 'failed'
    error = e instanceof Error ? e.message : String(e)
  } finally {
    active.delete(id)
  }
  transaction(() => {
    if (signal.aborted) status = 'stopped'
    if (status === 'succeeded' && team?.questions.size) post(db, id, 'question', [...team.questions].join('\n'))
    if (status === 'succeeded' && review) {
      const output = db.prepare('SELECT output FROM runs WHERE id=?').get(id)!.output
      post(db, id, 'note', `复核「${review}」\n${output}`)
    }
    db.prepare('UPDATE runs SET status = ?, endedAt = ?, error = ? WHERE id = ?')
      .run(status, new Date().toISOString(), error, id)
  })
  return status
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
const teams = taskTeam(db)
if (db.prepare('PRAGMA user_version').get()?.user_version === 5) {
  db.exec(`BEGIN;
    ALTER TABLE runs ADD COLUMN transferId INTEGER REFERENCES team_changes;
    ALTER TABLE runs ADD COLUMN parentRunId TEXT REFERENCES runs;
    PRAGMA user_version = 6;
    COMMIT;`)
}
const mail = mountMail(app, db, dir)
const practice = process.env.SWITCHBOARD_PRACTICE === '1' && process.env.SWITCHBOARD_LAB !== '1'
if (practice) {
  const { mountPractice } = await import('./practice.ts')
  mountPractice(app, dir)
}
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
    ? 'id, taskId, executor, agentId, transferId, parentRunId, replyTo, consultants, collaborate, status, startedAt, endedAt, question, sourceRunId, role, provider, model, cwd, sessionId, error, lastActivity, substr(output,1,160) AS output'
    : '*'
  const history = db.prepare(`SELECT ${fields} FROM runs WHERE taskId = ? ORDER BY rowid DESC`)
  const envelopes = db.prepare(`SELECT id, runId, fromName, agentId, toName, status, createdAt
    FROM mail WHERE taskId=? ORDER BY id`)
  return tasks.map(task => {
    const runs = history.all(task.id).map(({ file, requestId, consultants, collaborate, ...run }) => ({
      ...run, parentRunId: run.parentRunId, consultants: JSON.parse(String(consultants)), collaborate: !!collaborate,
      ...summary ? {} : { available: typeof file === 'string' && existsSync(file) },
    }))
    return { ...task, ...teams.read(Number(task.id)), board: board(Number(task.id)), consultations: envelopes.all(task.id),
      runs: runs.filter(r => !r.parentRunId), reviews: runs.filter(r => r.parentRunId) }
  })
}
app.get('/api/tasks', (_, res) => res.json(listTasks(false)))
app.get('/api/desk', (_, res) => {
  res.json({
    lab: process.env.SWITCHBOARD_LAB === '1',
    practice: practice ? 'available' : undefined,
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
app.post('/api/tasks/:id/team', (req, res) => {
  const id = Number(req.params.id)
  openTask(id)
  const updated = transaction(() => teams.update(id, req.body ?? {}))
  const transfer = updated.teamChanges.findLast(c => c.kind === 'transfer')
  if (transfer) {
    const earlier = db.prepare("SELECT id FROM runs WHERE taskId=? AND transferId<>? AND status='running'")
    for (const run of earlier.all(id, transfer.id)) active.get(String(run.id))?.abort()
  }
  res.json(updated)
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
    WHERE id=? AND EXISTS (SELECT 1 FROM runs WHERE taskId=tasks.id AND id=? AND status='succeeded' AND parentRunId IS NULL)
      AND NOT EXISTS (SELECT 1 FROM board WHERE taskId=tasks.id AND kind='question' AND (answer IS NULL OR runId=?))
      AND NOT EXISTS (SELECT 1 FROM runs WHERE taskId=tasks.id AND status='running')
    RETURNING acceptedAt, acceptedRunId`).get(new Date().toISOString(), runId ?? null, req.params.id, runId ?? null, runId ?? null)
  if (!record) return res.status(400).send('请选择本任务成功交付的成果')
  res.json(record)
})
interface Dispatch {
  task: ReturnType<typeof openTask>
  requestId: string
  agent: Agent
  consultants: Agent[]
  collaborate: boolean
  question: string | null
  source: string | null
  replyTo?: number
  scope?: string | null
  transferId?: number | null
  review?: { parentRunId: string; question: string }
}

function openTask(taskId: number) {
  const task = db.prepare(`SELECT tasks.*, projects.path FROM tasks
    LEFT JOIN projects ON tasks.projectId = projects.id WHERE tasks.id = ?`).get(taskId)
  if (!task) throw Error('没有这项任务')
  if (task.acceptedAt) throw Error('该任务已验收')
  return task
}

function schedule({ task, requestId, agent, consultants, collaborate, question, source, replyTo, scope = task.path as string | null,
  transferId = null, review }: Dispatch): Job {
  const taskId = Number(task.id)
  const cwd = typeof scope === 'string' ? projectRoot(scope) : null
  if (cwd !== scope) throw Error('项目目录指向已变化，请核对路径')
  let prompt = ['工作目标：' + task.goal, '背景：' + task.context, '验收要求：' + task.criteria].join('\n')
  const members = teams.read(taskId)
  const handovers = members.teamChanges.filter(c => c.kind === 'transfer')
  const transfer = handovers.at(-1)
  if (transferId !== null && (transfer?.id !== transferId || members.ownerAgentId !== agent.id || !collaborate)) {
    throw Error('负责人或授权已变更，请由当前负责人重新安排')
  }
  const participants = members.participantIds.map(id => teams.member(id).name)
  prompt += `\n负责人：${members.owner}。持续参与：${participants.join('、') || '无'}。参与不代表授权。`
  if (handovers.length) prompt += '\n交接记录：' + JSON.stringify(handovers.map(c => ({ owner: c.name, note: c.note })))
  if (transferId && !question) {
    const latest = db.prepare(`SELECT executor,output FROM runs WHERE taskId=? AND status='succeeded'
      AND parentRunId IS NULL AND NOT EXISTS (SELECT 1 FROM board WHERE runId=runs.id AND kind='question')
      ORDER BY rowid DESC LIMIT 1`).get(taskId)
    if (latest) prompt += `\n上次交付（${latest.executor}）：${latest.output}`
  }
  if (question) {
    const prior = db.prepare(`SELECT output FROM runs WHERE taskId=? AND id=? AND status='succeeded' AND parentRunId IS NULL
      AND NOT EXISTS (SELECT 1 FROM board WHERE runId=runs.id AND kind='question')`).get(taskId, source)
    if (!prior) throw Error('请选择本任务的原成果')
    prompt += '\n已有成果：' + prior.output + '\n补充要求：' + question
  }
  const entries = board(taskId)
  prompt += sharedContext(entries)
  if (review) prompt += '\n公开复核请求：' + review.question + '\n请独立分析，结论和依据将署名发布到本任务黑板。'
  if (replyTo) {
    const entry = entries.find(e => e.id === replyTo)!
    prompt += `\n本轮答复的是黑板 #${entry.id}：${entry.text}\n本次继续依据：${entry.answer}`
  }
  const id = crypto.randomUUID()
  db.prepare(`INSERT INTO runs(id, taskId, requestId, executor, startedAt, status, question,
      agentId, role, provider, model, cwd, sourceRunId, collaborate, consultants, replyTo, transferId, parentRunId)
    VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, taskId, requestId, agent.name, new Date().toISOString(), question,
      agent.id, agent.role, agent.provider, agent.model, cwd, source, Number(collaborate),
      JSON.stringify(consultants), replyTo ?? null, transferId, review?.parentRunId ?? null)
  const team: Collaboration | undefined = collaborate
    ? { taskId, board, consultants, consult: mail.consult, questions: new Set() } : undefined
  if (team && transferId) {
    team.review = async (member, text, signal) => {
      const job = schedule({
        task, scope: cwd, requestId: crypto.randomUUID(), agent: member, consultants: [], collaborate: false,
        question: null, source: null, review: { parentRunId: id, question: text },
      })
      const status = await execute(job, signal)
      if (status !== 'succeeded') throw Error(`${member.name} 复核未完成：${status}`)
      return String(db.prepare('SELECT output FROM runs WHERE id=?').get(job.id)!.output)
    }
  }
  return { id, prompt, agent, cwd, team, review: review?.question }
}

app.post('/api/tasks/:id/runs', (req, res) => {
  const taskId = Number(req.params.id)
  const { requestId, agentId, question = null, collaborate = false, consultantIds = [] } = req.body ?? {}
  if (typeof requestId !== 'string' || !requestId) return res.sendStatus(400)
  const previous = db.prepare('SELECT id FROM runs WHERE taskId=? AND requestId=?').get(taskId, requestId)
  if (previous) return res.json(previous)
  const task = openTask(taskId)
  if (question !== null && (typeof question !== 'string' || !question.trim())) {
    return res.status(400).send('请填写补充要求')
  }
  const agent = teams.member(agentId ?? null)
  if (typeof collaborate !== 'boolean' || !Array.isArray(consultantIds) ||
      !consultantIds.every(Number.isSafeInteger) || (!collaborate && consultantIds.length)) {
    return res.status(400).send('请核对协作授权')
  }
  const consultants = [...new Set<number>(consultantIds)].map(id => {
    const to = teams.member(id)
    if (id === agent.id) throw Error('请选择可咨询的其他成员')
    return to
  })
  const job = schedule({ task, agent, consultants, collaborate, question, requestId, transferId: req.body.transferId,
    source: question ? req.body.sourceRunId ?? null : null })
  void execute(job)
  res.status(201).json({ id: job.id })
})

app.post('/api/board/:id/answer', (req, res) => {
  const { text, resume } = req.body ?? {}
  if (typeof text !== 'string' || !text.trim() || typeof resume !== 'boolean') {
    return res.status(400).send('请填写答复，并选择是否继续')
  }
  const answer = text.trim()
  const entry = db.prepare(`SELECT b.id, b.taskId, b.answer, r.agentId, r.executor, r.role, r.provider, r.model,
    r.cwd, r.transferId, r.consultants, r.question, r.sourceRunId, next.id AS continuationId FROM board b
    JOIN runs r ON r.id=b.runId LEFT JOIN runs next ON next.replyTo=b.id
    WHERE b.kind='question' AND b.id=?`).get(req.params.id)
  if (!entry) return res.status(404).send('未找到该问题')
  if (entry.answer && entry.answer !== answer) return res.status(409).send('该问题已答复，请刷新')
  if (entry.continuationId || (entry.answer && !resume)) return res.json({ id: entry.continuationId })
  const job = transaction(() => {
    if (!entry.answer) {
      db.prepare('UPDATE board SET answer=?, answeredAt=? WHERE id=?')
        .run(answer, new Date().toISOString(), entry.id)
    }
    if (!resume) return
    return schedule({
      task: openTask(Number(entry.taskId)), scope: entry.cwd as string | null, replyTo: Number(entry.id), requestId: crypto.randomUUID(),
      agent: { id: Number(entry.agentId), name: String(entry.executor), role: String(entry.role),
        provider: String(entry.provider), model: String(entry.model) },
      transferId: entry.transferId as number | null,
      collaborate: true, consultants: JSON.parse(String(entry.consultants)),
      question: entry.question as string | null, source: entry.sourceRunId as string | null,
    })
  })
  if (job) void execute(job)
  res.json({ id: job?.id ?? null })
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
process.on('disconnect', () => {
  if (active.size || mail.active() || practice) process.exit()
  server.close()
  server.closeAllConnections()
})
