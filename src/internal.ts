import type { DatabaseSync } from 'node:sqlite'
import { investRun, readExclusive, readInvestment } from './investment.ts'
import type { Express } from 'express'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { pinResource, selectResource } from './project-resources.ts'
import type { Performer } from './choices.ts'
import type { RunQueue } from './model.ts'
import type { Program, Workflow } from './workflows.ts'

type Packet = {
  requestId: string; label: string; agentId: number; presetId?: string
  instruction: string; files: Record<string,string>; exclusive?: string[]
  singleImage?: { prompt: string; references: string[] }
}
type LocalStep = { program: Program; projectId: number; workflow: Workflow; origin: string }
type Runner = (id: string, agent: Performer, scope: string, prompt: string, program?: Program) => Promise<unknown>
const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
const positive = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0

export function installInternal(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS internal_runs(
    seq INTEGER PRIMARY KEY, runId TEXT UNIQUE NOT NULL REFERENCES runs, label TEXT NOT NULL,
    fingerprint TEXT NOT NULL, projectId INTEGER, workflowId INTEGER, revision INTEGER, origin TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS internal_history(
    sourceId INTEGER PRIMARY KEY REFERENCES tasks, target INTEGER NOT NULL REFERENCES tasks,
    originalParent INTEGER, runId TEXT NOT NULL UNIQUE REFERENCES runs
  ) STRICT;
  CREATE INDEX IF NOT EXISTS internal_target ON internal_history(target);
  CREATE INDEX IF NOT EXISTS tasks_by_parent ON tasks(parentTaskId);
  CREATE TABLE IF NOT EXISTS internal_flows(
    workflowId INTEGER NOT NULL, revision INTEGER NOT NULL, projectId INTEGER NOT NULL REFERENCES projects,
    taskId INTEGER NOT NULL REFERENCES tasks, PRIMARY KEY(workflowId,projectId)
  ) STRICT;`)
}

type ReadQueue = (id: string) => Pick<RunQueue, 'slot' | 'modelQueued'>

export function internalHistory(db: DatabaseSync, taskId: number, readQueue: ReadQueue) {
  const history = db.prepare(`SELECT h.sourceId AS sourceTaskId,t.goal AS label,r.id AS runId,r.executor AS agent,
      r.status,r.startedAt,a.digest FROM internal_history h JOIN tasks t ON t.id=h.sourceId
      JOIN runs r ON r.id=h.runId LEFT JOIN artifacts a ON a.runId=r.id WHERE h.target=?
    UNION ALL SELECT NULL,i.label,r.id,r.executor,r.status,r.startedAt,a.digest
      FROM internal_runs i JOIN runs r ON r.id=i.runId LEFT JOIN artifacts a ON a.runId=r.id WHERE r.taskId=?
    ORDER BY startedAt DESC`).all(taskId,taskId)
  return history.length ? history.map(({sourceTaskId,digest,...item})=>({
    ...item,sourceTaskId:sourceTaskId ?? undefined,artifact:!!digest,
    ...item.status === 'running' && { ...readQueue(String(item.runId)), exclusive: readExclusive(db, 'run', String(item.runId)) },
  })) : undefined
}

function subtask(db: DatabaseSync, id: number) {
  const t = db.prepare(`SELECT t.workRevision,
      (SELECT max(id) FROM team_changes WHERE taskId=t.id AND kind='transfer') AS ownerChangeId
    FROM tasks t JOIN tasks p ON p.id=t.parentTaskId
    WHERE t.id=? AND p.parentTaskId IS NULL AND t.projectId IS p.projectId
    AND t.canceledAt IS NULL AND t.archivedAt IS NULL AND t.closedAt IS NULL
    AND p.archivedAt IS NULL AND p.canceledAt IS NULL AND p.closedAt IS NULL`).get(id)
  if (!t || db.prepare('SELECT 1 FROM single_images WHERE taskId=?').get(id)) throw Error('请指定仍在推进的子任务')
  return t
}

function materialize(packet: Packet, db: DatabaseSync) {
  const {files,singleImage} = packet
  if (!files || Array.isArray(files) || typeof files!=='object' || Object.keys(files).length>32) throw Error('请指定本次分工的材料')
  const storage = dirname(String(db.prepare('PRAGMA database_list').get()!.file))
  const temp = realpathSync(tmpdir())
  const folder = mkdtempSync(join(temp === realpathSync(storage) ? dirname(temp) : temp,'switchboard-input-'))
  try {
    const data = new Map<string,Buffer>()
    for (const [name,b64] of Object.entries(files)) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(name) || typeof b64!=='string') throw Error('材料文件名或内容无效')
      const bytes = Buffer.from(b64,'base64')
      if (bytes.toString('base64')!==b64) throw Error('材料编码无效')
      writeFileSync(join(folder,name),bytes,{flag:'wx',mode:0o600})
      data.set(name,bytes)
    }
    if (singleImage) {
      const refs = singleImage.references
      if (hash(data.get('prompt.md') ?? '')!==singleImage.prompt || !data.get('prompt.md')?.length ||
          !Array.isArray(refs) || refs.length>5 ||
          refs.some((h,i)=>!data.has('ref-'+(i+1)+'.png') || hash(data.get('ref-'+(i+1)+'.png')!)!==h))
        throw Error('单图输入与已指定摘要不同')
    }
    return folder
  } catch (error) { rmSync(folder,{recursive:true,force:true}); throw error }
}


export function mountInternal(app: Express, db: DatabaseSync, transaction: <T>(fn:()=>T)=>T,
  readQueue: ReadQueue, performer: (agentId:number,presetId?:string)=>Performer, execute: Runner) {
  const lookup = db.prepare(`SELECT i.seq,i.label,i.workflowId,i.projectId,i.revision,i.origin,r.taskId,r.id AS runId,r.requestId,
    r.agentId, json_extract(r.choice,'$.id') AS presetId,r.status,r.startedAt,r.endedAt,r.error,
    s.request,s.expires,s.claimed,s.digest FROM internal_runs i JOIN runs r ON r.id=i.runId
    LEFT JOIN internal_images s ON s.runId=r.id WHERE i.runId=?`)
  function info(id: string) {
    const row = lookup.get(id)
    if (!row) throw Error('没有这次内部执行')
    const {request,expires,claimed,digest,...record} = row
    return { ...record, ...record.status === 'running' && readQueue(id),
      investment:readInvestment(db,'run',id),exclusive:readExclusive(db,'run',id),taskId:Number(row.taskId),runId:String(row.runId),seq:Number(row.seq),
      singleImage: request ? {request:JSON.parse(String(request)),expires,claimed,digest} : undefined }
  }
  function start(taskId:number, p: Packet, local?: LocalStep) {
    const { requestId,label,agentId,presetId,instruction,singleImage } = p
    if (!positive(taskId) || !positive(agentId) || ![requestId,label,instruction].every(s=>typeof s==='string' && s.trim()) ||
        label.length>200 || requestId.length>250 || instruction.length>8000) throw Error('请核对本次分工')
    const fingerprint = hash(JSON.stringify([p,local]))
    const prior = db.prepare('SELECT i.runId,i.fingerprint FROM internal_runs i JOIN runs r ON r.id=i.runId WHERE r.taskId=? AND r.requestId=?').get(taskId,requestId)
    if (prior) {
      if (prior.fingerprint!==fingerprint) throw Error('分工编号已使用，不能替换内容')
      return info(String(prior.runId))
    }
    const t = subtask(db,taskId)
    const agent = performer(agentId,presetId)
    if (singleImage && (agent.choice?.options.retry!==false || agent.choice.options.flags?.['tools:image_gen']!==true))
      throw Error('单图工位须启用生图并禁用重试')
    const id = randomUUID()
    const resource = local ? selectResource(db, local.projectId) : null
    if (local && !resource) throw Error('本地程序需要明确的项目资源')
    const cwd = resource?.path ?? materialize(p,db)
    try {
      const now = Date.now()
      db.prepare(`INSERT INTO runs(id,taskId,workRevision,requestId,executor,startedAt,status,agentId,role,provider,model,cwd,
        collaborate,consultants,autonomous,access,choice,ownerChangeId,promptDeliveryState)
        VALUES(?,?,?,?,?,?,'running',?,?,?,?,?,0,'[]',0,'develop',?,?,?)`)
        .run(id,taskId,t.workRevision,requestId,agent.name,new Date(now).toISOString(),agentId,agent.role,
          local?'local':agent.provider,local?'program':agent.model,cwd,JSON.stringify(agent.choice ?? null),
          t.ownerChangeId,local ? null : 'unsent')
      investRun(db, id, taskId, { exclusive: p.exclusive })
      if (local) pinResource(db, id, local.projectId, resource)
      db.prepare('INSERT INTO internal_runs(runId,label,fingerprint,projectId,workflowId,revision,origin) VALUES(?,?,?,?,?,?,?)')
        .run(id,label,fingerprint,local?.projectId??null,local?.workflow.id??null,local?.workflow.revision??null,local?.origin??null)
      if (singleImage) db.prepare('INSERT INTO internal_images(runId,request,expires) VALUES(?,?,?)')
        .run(id,JSON.stringify({prompt:singleImage.prompt,references:singleImage.references}),now+300000)
      const record = info(id)
      // Event receipts, the execution and its one-shot slot commit together.
      queueMicrotask(async () => {
        try {
          if (db.prepare("SELECT 1 FROM runs WHERE id=? AND status='running'").get(id))
            await execute(id,agent,cwd,instruction,local?.program)
        } finally { if (!local) rmSync(cwd,{recursive:true,force:true}) }
      })
      return record
    } catch (error) { if (!local) rmSync(cwd,{recursive:true,force:true}); throw error }
  }
  app.post('/api/tasks/:id/internal-runs',(req,res)=>{
    res.json(transaction(()=>start(Number(req.params.id),req.body)))
  })
  app.get('/api/runs/:id/internal',(req,res)=>{ res.json(info(req.params.id)) })
  app.get('/api/tasks/:id/internal-runs',(req,res)=>{
    const rows=db.prepare('SELECT i.runId FROM internal_runs i JOIN runs r ON r.id=i.runId WHERE r.taskId=? ORDER BY i.seq').all(Number(req.params.id))
    res.json(rows.map(r=>info(String(r.runId))))
  })
  app.post('/api/tasks/:id/organize',(req,res)=>{
    const target=Number(req.params.id)
    res.json(transaction(()=>organize(db,target,req.body)))
  })
  return (workflow:Workflow,projectId:number|null,input:object,origin:string,key:string)=>{
    const bound=db.prepare('SELECT * FROM internal_flows WHERE workflowId=? AND projectId=?').get(workflow.id,projectId)
    if (!bound) return
    const [step]=workflow.steps
    if (!workflow.enabled || bound.revision!==workflow.revision || !projectId || workflow.steps.length!==1 ||
        step.kind!=='program' || step.retries || Buffer.byteLength(JSON.stringify(input))>32768) throw Error('内部分工的流程版本、步骤或输入不符')
    return start(Number(bound.taskId), {requestId:'flow:'+hash(JSON.stringify([workflow.id,projectId,key])),label:workflow.name,
      agentId:step.agentId,instruction:workflow.goal,files:{}},{program:{step,input:JSON.stringify(input),attempt:1},workflow,origin,projectId})
  }
}

type Organization = {
  parentId:number; projectId:number
  sources:{taskId:number;runId:string;projectId:number;parentTaskId:number|null}[]
  workflows:{workflowId:number;projectId:number;revision:number}[]
}
function organize(db:DatabaseSync,target:number,input:Organization) {
  const {parentId,projectId,sources,workflows}=input
  if (!positive(target)||!positive(parentId)||target===parentId||!positive(projectId)||!Array.isArray(sources)||
      sources.length>500||!Array.isArray(workflows)||workflows.length>50) throw Error('请核对归属')
  if (db.prepare("SELECT 1 FROM runs WHERE taskId IN (?,?) AND status='running'").get(target,parentId)) throw Error('仍有在途执行')
  const get=db.prepare('SELECT * FROM tasks WHERE id=?')
  const t=get.get(target), p=get.get(parentId)
  if (!t||!p||p.parentTaskId||t.projectId!==projectId||p.projectId!==projectId||
      (t.parentTaskId && t.parentTaskId!==parentId)||db.prepare('SELECT 1 FROM child_reviews WHERE parentTaskId=?').get(target))
    throw Error('请核对未采用过子交付的工作及同项目父任务')
  for (const s of sources) {
    const before=get.get(s.taskId)
    if (!before||s.taskId===target||s.taskId===parentId||before.projectId!==s.projectId||
        (s.parentTaskId!==null && s.parentTaskId!==target)) throw Error('来源不匹配')
    const stored=db.prepare('SELECT * FROM internal_history WHERE sourceId=?').get(s.taskId)
    if (stored && stored.target===target && stored.runId===s.runId && stored.originalParent===s.parentTaskId) continue
    const runs=db.prepare('SELECT id,status FROM runs WHERE taskId=?').all(s.taskId)
    if (stored||before.parentTaskId!==s.parentTaskId||before.archivedAt||runs.length!==1||runs[0].id!==s.runId||
        !['failed','stopped','succeeded','interrupted'].includes(String(runs[0].status))||
        db.prepare(`SELECT 1 FROM tasks WHERE parentTaskId=:id UNION ALL SELECT 1 FROM pending_questions WHERE taskId=:id
          UNION ALL SELECT 1 FROM pending_rounds WHERE taskId=:id UNION ALL SELECT 1 FROM work_plans WHERE taskId=:id OR sourceId=:id
          UNION ALL SELECT 1 FROM workflow_tasks WHERE taskId=:id AND json_extract(state,'$.status')<>'completed'
          UNION ALL SELECT 1 FROM mail WHERE taskId=:id AND status IN ('queued','running')`).get({id:s.taskId}))
      throw Error('来源工作不是已核实的独立执行')
    db.prepare('INSERT INTO internal_history VALUES(?,?,?,?)').run(s.taskId,target,s.parentTaskId,s.runId)
    db.prepare('UPDATE tasks SET archivedAt=?,parentTaskId=NULL WHERE id=?').run(new Date().toISOString(),s.taskId)
  }
  if (db.prepare('SELECT 1 FROM tasks WHERE parentTaskId=?').get(target)) throw Error('归组后仍有第三层工作')
  db.prepare('UPDATE tasks SET parentTaskId=? WHERE id=?').run(parentId,target)
  subtask(db,target)
  for(const {workflowId,projectId:scope,revision} of workflows) {
    const row=db.prepare('SELECT config FROM workflows WHERE id=? AND revision=?').get(workflowId,revision)
    const flow=row && JSON.parse(String(row.config))
    if (!flow?.enabled||flow.steps.length!==1||flow.steps[0].kind!=='program'||flow.steps[0].retries) throw Error('只能归入指定版本的单步无重试程序')
    const old=db.prepare('SELECT * FROM internal_flows WHERE workflowId=? AND projectId=?').get(workflowId,scope)
    if (old && (old.taskId!==target || old.revision!==revision)) throw Error('工作流已有归属')
    if (!old) db.prepare('INSERT INTO internal_flows VALUES(?,?,?,?)').run(workflowId,revision,scope,target)
  }
  return {taskId:target,parentId,sources:sources.length,workflows:workflows.length}
}
