import type { DatabaseSync } from 'node:sqlite'
import type { Express } from 'express'
import type { Static } from 'typebox'
import { workflowSchema as schema, type step } from './automation-schema.ts'
import { Value } from 'typebox/value'
import { performer } from './profiles.ts'
import type { Agent } from './model.ts'
import { fieldEquals } from './events.ts'
import { temporaryFailure } from './supervision.ts'
import { selectResource, type ResourceChoice } from './project-resources.ts'
import { isSqliteBusy } from './sqlite-lock.ts'


export type Step = Static<typeof step>
export type Workflow = Static<typeof schema> & { id: number; revision: number }
export type Instance = {
  resource?: ResourceChoice
  taskId: number; scope: string | null; definition: Workflow; revision: number; cursor: number; previous: string | null
  status: 'ready' | 'running' | 'paused' | 'approval' | 'question' | 'failed' | 'stopped' | 'completed'
  attempt?: number; retryAt?: string
  runId?: string; origin: string; log: { at: string; index: number; message: string; runId?: string }[]
}
export type WorkflowView = { definitions: Workflow[]; instances: Instance[] }

export type Program = { step: Extract<Step, { kind: 'program' }>; input: string; attempt: number }
type Action = Extract<Step, { kind: 'program' | 'agent' }>
type DispatchStep = (item: Instance, step: Action, input: string) => string
const now = () => new Date().toISOString()

function note(item: Instance, message: string, runId?: string) {
  item.log.push({ at: now(), index: item.cursor, message, runId })
}
function advance(item: Instance, target?: string) {
  const steps = item.definition.steps
  item.cursor = !target ? item.cursor + 1 : target === 'end' ? steps.length : steps.findIndex(s => s.id === target)
  item.status = item.cursor === steps.length ? 'completed' : 'ready'
  delete item.runId
  delete item.attempt
  delete item.retryAt
}

export function mountWorkflows(app: Express, db: DatabaseSync, transaction: <T>(write: () => T) => T,
  createTask: (input: { goal: string; projectId: number | null; context: string }, creator: string) => number,
  dispatch: DispatchStep, stop: (runId: string) => void, paused: () => boolean,
  internal: ReturnType<typeof import('./internal.ts').mountInternal>, notify: () => void) {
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
    WHERE json_extract(state,'$.status') IN ('ready','running')
    AND EXISTS (SELECT 1 FROM tasks WHERE id=workflow_tasks.taskId AND canceledAt IS NULL)`)
  const run = db.prepare(`SELECT r.status,r.output,r.error,r.executor,r.promptDeliveryState,
    EXISTS (SELECT 1 FROM deliveries d WHERE d.id=r.id) AS delivered FROM runs r WHERE r.id=?`)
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
    const projectId = db.prepare('SELECT projectId FROM tasks WHERE id=?').get(taskId)!.projectId as number | null
    const project = selectResource(db, projectId)
    if (flow.steps.some(s => s.kind === 'program')) {
      if (!project?.path) throw Error('本地程序步骤需要选择项目和唯一资源')
      if (Buffer.byteLength(JSON.stringify(input)) > 32768) throw Error('本地程序输入超过 32 KiB，请将大文件放在项目中')
    }
    const resource = project ? { id: project.id, revision: project.revision } : undefined
    const item: Instance = { taskId, resource, scope: project?.path ?? null, definition: flow, revision: 1, status: 'ready', cursor: 0, previous: null, origin, log: [] }
    note(item, '启动 · ' + origin)
    db.prepare('INSERT INTO workflow_tasks(taskId,requestId,input,state) VALUES (?,?,?,?)')
      .run(taskId, requestId, JSON.stringify(input), JSON.stringify(item))
  }
  function list() { return db.prepare('SELECT * FROM workflows ORDER BY id DESC').all().map(definition) }
  app.get('/api/workflows', (_, res) => {
    const definitions = list()
    const instances = db.prepare('SELECT state FROM workflow_tasks ORDER BY taskId DESC').all().map(r => JSON.parse(String(r.state)))
    const bindings = db.prepare('SELECT * FROM internal_flows ORDER BY workflowId,projectId').all()
    res.json({ definitions, instances, ...(bindings.length ? { bindings } : {}) })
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
      if (s.kind === 'agent' || s.kind === 'program') {
        const agent = db.prepare('SELECT * FROM active_agents WHERE id=?').get(s.agentId)
        if (!agent) throw Error('请选择执行成员')
        if (s.kind === 'agent' && s.presetId) performer(db, agent as unknown as Agent, s.presetId)
        if (s.kind === 'program' && [s.text, s.verify].some(command => command.includes('\0') || Buffer.byteLength(command) > 32768))
          throw Error('程序或核验命令含空字符或超过 32 KiB')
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
      const execution = internal(flow,projectId,input,'手动启动',requestId)
      if (execution) return execution
      const id = createTask({ projectId, goal: flow.goal, context: '工作流输入：' + JSON.stringify(input) }, '工作流 · ' + flow.name)
      attach(flow, id, input, '手动启动', requestId)
      return id
    })
    res.status(201).json(typeof taskId === 'number' ? { taskId } : taskId)
  })
  app.post('/api/workflows/tasks/:id', (req, res) => {
    const item = instance(Number(req.params.id))
    const { action, revision } = req.body ?? {}
    if (!item || item.revision !== revision) return res.status(409).send('步骤状态已更新，请刷新后再操作')
    if (db.prepare('SELECT canceledAt FROM tasks WHERE id=?').get(item.taskId)?.canceledAt) {
      return res.status(409).send('工作已取消，请先重新开启')
    }
    const current = item.definition.steps[item.cursor]
    if (action === 'approve' && item.status === 'approval' && current.kind === 'confirm') {
      note(item, '人工通过')
      advance(item, current.next)
    } else if (action === 'resume' && item.status === 'paused') {
      // 取消可能恰好落在执行完成与调度器读取结果之间，已有成功结果不重做。
      item.status = item.runId && run.get(item.runId)?.status === 'succeeded' ? 'running' : 'ready'
      note(item, '手动继续流程', item.runId)
    } else if (action === 'retry' && item.status === 'failed') {
      note(item, '人工重试', item.runId)
      delete item.retryAt
      item.status = 'ready'
    } else if ((action === 'reject' && item.status === 'approval') ||
      (action === 'stop' && item.status !== 'completed' && item.status !== 'stopped')) {
      note(item, action === 'reject' ? '人工拒绝' : '人工停止')
      item.status = 'stopped'
      delete item.retryAt
    } else throw Error('当前步骤不接受此操作')
    save(item)
    if (item.status === 'stopped' && item.runId) stop(item.runId)
    res.json(item)
  })

  function evaluate(item: Instance, input: string) {
    const production = item.definition.steps.some(s => s.kind === 'program')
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
      if (production) item.attempt = (item.attempt ?? 0) + 1
      delete item.retryAt
      if (item.scope) {
        const projectId = db.prepare('SELECT projectId FROM tasks WHERE id=?').get(item.taskId)!.projectId as number | null
        if (!item.resource || selectResource(db, projectId, item.resource)?.path !== item.scope) {
          throw Error('原工作流资源无法核实，未启动执行')
        }
      }
      item.runId = dispatch(item, current, input)
      item.status = 'running'
      note(item, current.kind === 'program' ? '本地程序 · 第 ' + item.attempt + ' 次尝试' : '已委派 · ' + current.text, item.runId)
      return true
    } else {
      const result = run.get(item.runId!)!
      if (result.status === 'interrupted') throw Error('步骤已失联，先核对原执行结果，不自动重试')
      if (result.status === 'stopped' && db.prepare("SELECT 1 FROM continuations WHERE runId=? AND state='withdrawn'").get(item.runId!)) {
        item.status = 'stopped'
        note(item, String(result.error || '步骤已撤回'), item.runId)
        return
      }
      if (production && result.status !== 'succeeded') {
        const reason = String(result.error || '执行已停止')
        const safeResume = (result.promptDeliveryState === 'received' || result.promptDeliveryState === 'unsent') &&
          (temporaryFailure(result.error) || result.error === '长时间无进展，已停止本次执行')
        const retries = current.kind === 'program' ? current.retries : safeResume ? 3 : 0
        if (result.status === 'stopped') {
          item.status = 'stopped'
          note(item, reason, item.runId)
        } else if ((item.attempt ?? 1) <= retries) {
          item.status = 'ready'
          item.retryAt = new Date(Date.now() + 1000 * 2 ** ((item.attempt ?? 1) - 1)).toISOString()
          note(item, reason + (current.kind === 'program' ? '，将从原始输入自动重试' : '，将核对回执后接续'), item.runId)
        } else {
          item.status = 'failed'
          note(item, retries ? reason + '，自动重试次数已用完' : reason, item.runId)
        }
        return
      }
      if (result.status !== 'succeeded') throw Error(String(result.error || `执行未完成 · ${result.status}`))
      if (db.prepare("SELECT 1 FROM board WHERE kind='question' AND runId=?").get(item.runId!)) {
        item.status = 'question'
        note(item, '请到工作黑板答复并继续', item.runId)
      } else {
        note(item, `${result.executor} ${result.delivered ? '已交付' : '已完成步骤'}`, item.runId)
        item.previous = item.runId!
        advance(item, current.next)
      }
    }
  }
  function tick() {
    if (paused()) return
    for (const row of runnable.all()) {
      const item: Instance = JSON.parse(String(row.state))
      if (item.retryAt && Date.parse(item.retryAt) > Date.now()) continue
      if (item.status === 'running' && run.get(item.runId!)?.status === 'running') continue
      try {
        const ready = transaction(() => {
          const queued = evaluate(item, String(row.input))
          save(item)
          return queued
        })
        if (ready) notify()
      } catch (error) {
        if (isSqliteBusy(error)) return
        const failed = instance(item.taskId)!
        failed.status = 'failed'
        note(failed, error instanceof Error ? error.message : String(error), failed.runId)
        save(failed)
      }
    }
  }
  setInterval(() => {
    try { tick() } catch (error) { console.error('工作流调度失败，稍后重查', error) }
  }, 500).unref()
  return {
    get, list, instance, internal,
    trigger(id: number, taskId: number, input: object, origin: string) {
      const flow = get(id)
      if (!flow.enabled) return false
      if (flow.steps.some(s => s.kind === 'program') && !db.prepare('SELECT projectId FROM tasks WHERE id=?').get(taskId)?.projectId) return false
      attach(flow, taskId, input, origin, null)
      return true
    },
    resume(taskId: number, prior: string, job: { id: string; work: { priorRequest: string } }) {
      const item = instance(taskId)
      if (!item || item.runId !== prior || !['running', 'question'].includes(item.status)) return
      const current = item.definition.steps[item.cursor]
      if (current.kind !== 'agent') return
      job.work.priorRequest += '\n工作流步骤：' + current.text
      item.status = 'running'
      item.runId = job.id
      note(item, '按答复继续', job.id)
      save(item)
    },
    pause(taskId: number) {
      const item = instance(taskId)
      if (!item || (item.status !== 'ready' && item.status !== 'running')) return
      item.status = 'paused'
      delete item.retryAt
      note(item, '工作已取消，流程暂停', item.runId)
      save(item)
    },
    withdraw(taskId: number, reason: string) {
      const item = instance(taskId)
      if (!item || !item.definition.steps.some(s => s.kind === 'program') ||
          item.status === 'completed' || item.status === 'stopped') return
      item.status = 'stopped'
      delete item.retryAt
      note(item, reason, item.runId)
      save(item)
      return item.runId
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
