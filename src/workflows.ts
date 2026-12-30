import type { DatabaseSync } from 'node:sqlite'
import type { Express } from 'express'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { performer } from './profiles.ts'
import type { Agent } from './model.ts'
import { fieldEquals } from './events.ts'

const text = Type.String({ pattern: '\\S' })
const action = { id: text, text, next: Type.Optional(Type.String()) }
const step = Type.Union([
  Type.Object({ ...action, kind: Type.Literal('agent'), agentId: Type.Integer(), presetId: Type.Optional(text) }, { additionalProperties: false }),
  Type.Object({ ...action, kind: Type.Literal('confirm') }, { additionalProperties: false }),
  Type.Object({ id: text, kind: Type.Literal('branch'), field: Type.String(), equals: Type.String(), yes: Type.String(), no: Type.String() }, { additionalProperties: false }),
])
const schema = Type.Object({ name: text, goal: text, enabled: Type.Boolean(), steps: Type.Array(step, { minItems: 1 }) })
export type Step = Static<typeof step>
export type Workflow = Static<typeof schema> & { id: number; revision: number }
export type Instance = {
  taskId: number; scope: string | null; definition: Workflow; revision: number; cursor: number; previous: string | null
  status: 'ready' | 'running' | 'approval' | 'question' | 'failed' | 'stopped' | 'completed'
  runId?: string; origin: string; log: { at: string; index: number; message: string; runId?: string }[]
}
export type WorkflowView = { definitions: Workflow[]; instances: Instance[] }

type DispatchStep = (taskId: number, agentId: number, text: string, previous: string | null, scope: string | null, presetId?: string) => { id: string; start: () => void }
const now = () => new Date().toISOString()

function note(item: Instance, message: string, runId?: string) {
  item.log.push({ at: now(), index: item.cursor, message, runId })
}
function advance(item: Instance, target?: string) {
  const steps = item.definition.steps
  item.cursor = !target ? item.cursor + 1 : target === 'end' ? steps.length : steps.findIndex(s => s.id === target)
  item.status = item.cursor === steps.length ? 'completed' : 'ready'
  delete item.runId
}

export function mountWorkflows(app: Express, db: DatabaseSync, transaction: <T>(write: () => T) => T,
  createTask: (input: { goal: string; projectId: number | null; context: string }, creator: string) => number,
  dispatch: DispatchStep, stop: (runId: string) => void, paused: () => boolean) {
  db.exec(`CREATE TABLE IF NOT EXISTS workflows (
    id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, config TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS workflow_tasks (
    taskId INTEGER PRIMARY KEY REFERENCES tasks, requestId TEXT UNIQUE, input TEXT NOT NULL, state TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS workflow_status ON workflow_tasks(json_extract(state,'$.status'));`)
  const read = db.prepare('SELECT * FROM workflows WHERE id=?')
  const stored = db.prepare('SELECT state FROM workflow_tasks WHERE taskId=?')
  const update = db.prepare('UPDATE workflow_tasks SET state=? WHERE taskId=?')
  const runnable = db.prepare(`SELECT state,input FROM workflow_tasks
    WHERE json_extract(state,'$.status') IN ('ready','running')`)
  const run = db.prepare(`SELECT status,output,error,executor FROM runs WHERE id=?`)
  function definition(row: Record<string, unknown>): Workflow {
    return { ...JSON.parse(String(row.config)), id: row.id, revision: row.revision }
  }
  function get(id: number) {
    const row = read.get(id)
    if (!row) throw Error('没有这个工作流')
    return definition(row)
  }
  function save(item: Instance) {
    item.revision++
    update.run(JSON.stringify(item), item.taskId)
  }
  function instance(taskId: number): Instance | undefined {
    const row = stored.get(taskId)
    return row && JSON.parse(String(row.state))
  }
  function attach(flow: Workflow, taskId: number, input: object, origin: string, requestId: string | null) {
    const project = db.prepare('SELECT path FROM projects JOIN tasks ON tasks.projectId=projects.id WHERE tasks.id=?').get(taskId)
    const item: Instance = { taskId, scope: project ? String(project.path) : null, definition: flow, revision: 1, status: 'ready', cursor: 0, previous: null, origin, log: [] }
    note(item, '启动 · ' + origin)
    db.prepare('INSERT INTO workflow_tasks(taskId,requestId,input,state) VALUES (?,?,?,?)')
      .run(taskId, requestId, JSON.stringify(input), JSON.stringify(item))
  }
  function list() { return db.prepare('SELECT * FROM workflows ORDER BY id DESC').all().map(definition) }
  app.get('/api/workflows', (_, res) => {
    const definitions = list()
    const instances = db.prepare('SELECT state FROM workflow_tasks ORDER BY taskId DESC').all().map(r => JSON.parse(String(r.state)))
    res.json({ definitions, instances })
  })
  app.post(['/api/workflows', '/api/workflows/:id'], (req, res) => {
    const { name, enabled, steps, goal, revision } = req.body ?? {}
    const config = { name, enabled, steps, goal }
    if (!Value.Check(schema, config)) throw Error('请填写工作流名称、目标和每个步骤的内容，并选择执行成员')
    const ids = new Set(['end'])
    for (const s of [...config.steps].reverse()) {
      if (ids.has(s.id)) throw Error('步骤编号重复')
      const targets = s.kind === 'branch' ? [s.yes, s.no] : [s.next]
      if (targets.some(target => target && !ids.has(target))) throw Error('跳转目标必须是后续步骤或结束')
      if (s.kind === 'agent') {
        const agent = db.prepare('SELECT * FROM active_agents WHERE id=?').get(s.agentId)
        if (!agent) throw Error('请选择执行成员')
        if (s.presetId) performer(db, agent as unknown as Agent, s.presetId)
      }
      if (s.kind === 'branch' && !s.field && !s.equals) throw Error('请填写要匹配的输出文本')
      ids.add(s.id)
    }
    const json = JSON.stringify(config)
    if (req.params.id) {
      const row = db.prepare('UPDATE workflows SET config=?,revision=revision+1 WHERE id=? AND revision=? RETURNING *')
        .get(json, Number(req.params.id), revision ?? null)
      if (!row) return res.status(409).send('工作流已修改，请刷新页面')
      return res.json(definition(row))
    }
    res.status(201).json(definition(db.prepare('INSERT INTO workflows(revision,config) VALUES(1,?) RETURNING *').get(json)!))
  })
  app.post('/api/workflows/:id/start', (req, res) => {
    const { input = {}, projectId = null, revision, requestId } = req.body ?? {}
    if (typeof requestId !== 'string' || !requestId || !input || typeof input !== 'object' || Array.isArray(input)) throw Error('请提交启动编号和 JSON 对象')
    const previous = db.prepare('SELECT taskId,state FROM workflow_tasks WHERE requestId=?').get(requestId)
    if (previous) {
      if (JSON.parse(String(previous.state)).definition.id !== Number(req.params.id)) return res.sendStatus(409)
      return res.json({ taskId: previous.taskId })
    }
    const flow = get(Number(req.params.id))
    if (!flow.enabled) throw Error('工作流已停用')
    if (flow.revision !== revision) return res.status(409).send('工作流已修改，请刷新页面')
    if (projectId !== null && (!Number.isSafeInteger(projectId) || !db.prepare('SELECT id FROM projects WHERE id=?').get(projectId))) throw Error('项目不存在')
    const taskId = transaction(() => {
      const id = createTask({ projectId, goal: flow.goal, context: '工作流输入：' + JSON.stringify(input) }, '工作流 · ' + flow.name)
      attach(flow, id, input, '手动启动', requestId)
      return id
    })
    res.status(201).json({ taskId })
  })
  app.post('/api/workflows/tasks/:id', (req, res) => {
    const item = instance(Number(req.params.id))
    const { action, revision } = req.body ?? {}
    if (!item || item.revision !== revision) return res.status(409).send('步骤状态已更新，请刷新后再操作')
    const current = item.definition.steps[item.cursor]
    if (action === 'approve' && item.status === 'approval' && current.kind === 'confirm') {
      note(item, '人工通过')
      advance(item, current.next)
    } else if (action === 'retry' && item.status === 'failed') {
      note(item, '人工重试')
      delete item.runId
      item.status = 'ready'
    } else if ((action === 'reject' && item.status === 'approval') ||
      (action === 'stop' && item.status !== 'completed' && item.status !== 'stopped')) {
      note(item, action === 'reject' ? '人工拒绝' : '人工停止')
      item.status = 'stopped'
    } else throw Error('当前步骤不接受此操作')
    save(item)
    if (item.status === 'stopped' && item.runId) stop(item.runId)
    res.json(item)
  })

  function evaluate(item: Instance, input: string) {
    const current = item.definition.steps[item.cursor]
    if (current.kind === 'branch') {
      const matched = current.field ? fieldEquals(JSON.parse(input), current.field, current.equals) :
        !!item.previous && String(run.get(item.previous)?.output).includes(current.equals)
      note(item, matched ? '条件成立' : '条件不成立')
      advance(item, matched ? current.yes : current.no)
    } else if (current.kind === 'confirm') {
      item.status = 'approval'
      note(item, '等待确认 · ' + current.text)
    } else if (item.status === 'ready') {
      const job = dispatch(item.taskId, current.agentId, current.text, item.previous, item.scope, current.presetId)
      item.runId = job.id
      item.status = 'running'
      note(item, '已委派 · ' + current.text, job.id)
      return job.start
    } else {
      const result = run.get(item.runId!)!
      if (result.status !== 'succeeded') throw Error(String(result.error || `执行未完成 · ${result.status}`))
      if (db.prepare("SELECT 1 FROM board WHERE kind='question' AND runId=?").get(item.runId!)) {
        item.status = 'question'
        note(item, '请到工作黑板答复并继续', item.runId)
      } else {
        note(item, `${result.executor} 已交付`, item.runId)
        item.previous = item.runId!
        advance(item, current.next)
      }
    }
  }
  function tick() {
    if (paused()) return
    for (const row of runnable.all()) {
      const item: Instance = JSON.parse(String(row.state))
      if (item.status === 'running' && run.get(item.runId!)?.status === 'running') continue
      try {
        const start = transaction(() => {
          const launch = evaluate(item, String(row.input))
          save(item)
          return launch
        })
        start?.()
      } catch (error) {
        const failed = instance(item.taskId)!
        failed.status = 'failed'
        note(failed, error instanceof Error ? error.message : String(error), failed.runId)
        save(failed)
      }
    }
  }
  setInterval(tick, 500).unref()
  return {
    get, list,
    trigger(id: number, taskId: number, input: object, origin: string) {
      const flow = get(id)
      if (!flow.enabled) return false
      attach(flow, taskId, input, origin, null)
      return true
    },
    resume(taskId: number, prior: string, job: { id: string; prompt: string }) {
      const item = instance(taskId)
      if (!item || item.runId !== prior || !['running', 'question'].includes(item.status)) return
      const current = item.definition.steps[item.cursor]
      if (current.kind !== 'agent') return
      job.prompt += '\n工作流步骤：' + current.text
      item.status = 'running'
      item.runId = job.id
      note(item, '按答复继续', job.id)
      save(item)
    },
    accepted(taskId: number) {
      const item = instance(taskId)
      if (item && item.status !== 'completed' && item.status !== 'stopped') {
        note(item, '工作已验收，不再推进')
        item.status = 'stopped'
        save(item)
      }
    },
  }
}
