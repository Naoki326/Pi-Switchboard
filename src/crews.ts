import type { DatabaseSync } from 'node:sqlite'
import { Type } from 'typebox'
import { Value } from 'typebox/value'
import type { Crew } from './model.ts'

const identifier = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
const crewInput = Type.Object({
  name: Type.String({ pattern: '\\S', maxLength: 60 }),
  leadId: identifier,
  members: Type.Array(Type.Object({ agentId: identifier, duty: Type.String({ maxLength: 200 }) })),
  habit: Type.String({ maxLength: 2000 }),
  revision: Type.Optional(identifier),
})

function conflict(): never {
  throw Object.assign(new Error('团队已修改，请刷新后重试'), { status: 409 })
}

function definition(row: Record<string, unknown>): Crew {
  return { ...JSON.parse(String(row.config)), id: row.id, revision: row.revision }
}

export function crewStore(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS crews (
    id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, config TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS project_crews (
    projectId INTEGER PRIMARY KEY REFERENCES projects, crewId INTEGER NOT NULL REFERENCES crews
  ) STRICT;
  CREATE TABLE IF NOT EXISTS task_crews (
    taskId INTEGER PRIMARY KEY REFERENCES tasks, snapshot TEXT NOT NULL
  ) STRICT;`)

  const active = db.prepare('SELECT 1 FROM active_agents WHERE id=?')
  const find = db.prepare('SELECT * FROM crews WHERE id=?')
  const project = db.prepare('SELECT crewId FROM project_crews WHERE projectId=?')
  const snapshot = db.prepare('SELECT snapshot FROM task_crews WHERE taskId=?')

  function checkActive(members: Crew['members']) {
    for (const { agentId } of members) {
      if (!active.get(agentId)) throw Error('团队中有成员不存在或已停用，请重新选择')
    }
  }
  function get(crewId: unknown): Crew {
    const row = Value.Check(identifier, crewId) && find.get(crewId)
    if (!row) throw Error('找不到这个团队')
    return definition(row)
  }
  function list(): Crew[] {
    return db.prepare('SELECT * FROM crews ORDER BY id').all().map(definition)
  }
  function save(input: unknown, id?: number): Crew {
    if (!Value.Check(crewInput, input)) throw Error('请核对团队名称、负责人、成员职责、协作习惯和版本')
    const { name, leadId, habit, revision } = input
    const members = input.members.map(({ agentId, duty }) => ({ agentId, duty: duty.trim() }))
    const ids = new Set(members.map(m => m.agentId))
    if (ids.size !== members.length) throw Error('团队成员不能重复')
    if (!ids.has(leadId)) throw Error('负责人必须在团队名单中')
    checkActive(members)
    const config = JSON.stringify({ name: name.trim(), leadId, members, habit: habit.trim() })
    if (id === undefined) {
      return definition(db.prepare('INSERT INTO crews(revision,config) VALUES(1,?) RETURNING *').get(config)!)
    }
    if (revision === undefined) conflict()
    const row = db.prepare('UPDATE crews SET config=?,revision=revision+1 WHERE id=? AND revision=? RETURNING *')
      .get(config, id, revision)
    if (!row) conflict()
    return definition(row)
  }
  function setDefault(projectId: number, crewId: unknown): void {
    if (!db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) throw Error('项目不存在')
    if (crewId === null) {
      db.prepare('DELETE FROM project_crews WHERE projectId=?').run(projectId)
      return
    }
    const crew = get(crewId)
    checkActive(crew.members)
    db.prepare(`INSERT INTO project_crews(projectId,crewId) VALUES(?,?)
      ON CONFLICT(projectId) DO UPDATE SET crewId=excluded.crewId`).run(projectId, crew.id)
  }
  function defaultFor(projectId: number): number | null {
    const row = project.get(projectId)
    return row ? Number(row.crewId) : null
  }
  function capture(taskId: number, crewId: unknown, revision: unknown, agentId: unknown): void {
    const crew = get(crewId)
    if (revision !== crew.revision) conflict()
    checkActive(crew.members)
    if (agentId != null && !crew.members.some(m => m.agentId === agentId)) throw Error('请选择团队内的成员')
    db.prepare('INSERT INTO task_crews(taskId,snapshot) VALUES(?,?)').run(taskId, JSON.stringify(crew))
  }
  function read(taskId: number): Crew | undefined {
    const row = snapshot.get(taskId)
    return row && JSON.parse(String(row.snapshot))
  }
  function inherit(parentTaskId: number, childTaskId: number): void {
    db.prepare('INSERT INTO task_crews(taskId,snapshot) SELECT ?,snapshot FROM task_crews WHERE taskId=?')
      .run(childTaskId, parentTaskId)
  }
  return { list, save, setDefault, defaultFor, capture, read, inherit }
}
