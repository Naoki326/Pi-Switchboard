import type { DatabaseSync } from 'node:sqlite'
import type { Agent, TeamChange } from './model.ts'

export function taskTeam(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS team_changes (
    id INTEGER PRIMARY KEY, taskId INTEGER NOT NULL REFERENCES tasks,
    kind TEXT NOT NULL, agentId INTEGER REFERENCES agents, name TEXT NOT NULL,
    note TEXT NOT NULL, createdAt TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS changes_by_task ON team_changes(taskId);`)
  if (!db.prepare("SELECT 1 FROM pragma_table_info('team_changes') WHERE name='presetId'").get()) {
    db.exec('ALTER TABLE team_changes ADD COLUMN presetId TEXT')
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('agents') WHERE name='deletedAt'").get()) {
    db.exec(`BEGIN;
      ALTER TABLE agents ADD COLUMN deletedAt TEXT;
      CREATE VIEW active_agents AS SELECT id,name,role,provider,model FROM agents WHERE deletedAt IS NULL;
      COMMIT;`)
  }
  const find = db.prepare('SELECT * FROM active_agents WHERE id=?')
  const active = (id: number) => !!find.get(id)
  const identity = db.prepare('SELECT name FROM agents WHERE id=?')
  function member(id: number): Agent {
    const agent = find.get(id)
    if (!agent) throw Error('找不到这位成员')
    return agent as unknown as Agent
  }
  const events = db.prepare('SELECT id,kind,agentId,name,note,createdAt,presetId FROM team_changes WHERE taskId=? ORDER BY id')
  function read(taskId: number) {
    const teamChanges = events.all(taskId) as unknown as TeamChange[]
    const transfer = teamChanges.findLast(c => c.kind === 'transfer')
    const ownerAgentId = transfer?.agentId ?? null
    const participants = new Set<number>()
    for (const change of teamChanges) {
      if (change.kind === 'join') participants.add(change.agentId!)
      if (change.kind === 'leave') participants.delete(change.agentId!)
    }
    return {
      ownerAgentId, owner: ownerAgentId === null ? '我' : String(identity.get(ownerAgentId)!.name),
      participantIds: [...participants].filter(active), teamChanges,
    }
  }
  const insert = db.prepare(`INSERT INTO team_changes(taskId,kind,agentId,name,note,createdAt,presetId)
    VALUES (?,?,?,?,?,?,?)`)
  function update(taskId: number, body: { revision: number; ownerAgentId: number | null; participantIds: number[]; note?: string; presetId?: string | null }) {
    const { revision, ownerAgentId, participantIds, note = '' } = body
    if ((ownerAgentId !== null && !Number.isSafeInteger(ownerAgentId)) || typeof note !== 'string' ||
        !Array.isArray(participantIds) || !participantIds.every(Number.isSafeInteger)) throw Error('请核对负责人和参与者')
    const before = read(taskId)
    if (revision !== (before.teamChanges.at(-1)?.id ?? 0)) throw Error('工作成员已有变化，请刷新')
    const at = new Date().toISOString()
    function add(kind: TeamChange['kind'], id: number | null, message = '') {
      insert.run(taskId, kind, id, id === null ? '我' : member(id).name, message, at, kind === 'transfer' && id !== null ? body.presetId ?? null : null)
    }
    if (ownerAgentId !== before.ownerAgentId) add('transfer', ownerAgentId, note.trim())
    const next = new Set(participantIds)
    for (const id of before.participantIds) if (!next.has(id)) add('leave', id)
    for (const id of next) if (!before.participantIds.includes(id)) add('join', id)
    return read(taskId)
  }
  return { read, update, member, active }
}
