import type { DatabaseSync } from 'node:sqlite'
import type { Task } from './model.ts'
import { deliveries, progressOf } from './progress.ts'
import type { requirements } from './requirements.ts'
import type { taskTeam } from './team.ts'

// Resolve the same facts for the desk and for each lookup, never from a previous reply.
export function currentWork(db: DatabaseSync, needs: ReturnType<typeof requirements>, teams: ReturnType<typeof taskTeam>, taskSummary: (id: number) => Task | undefined) {
  function read(id: number) {
    return { ...needs.current(id), ...teams.read(id) }
  }

  // A title in the original conversation can still locate the work. Only the
  // effective goal is returned, even when the original title matched.
  const candidates = db.prepare(`SELECT id,goal,projectId FROM tasks t WHERE instr(goal,?) OR EXISTS
    (SELECT 1 FROM requirement_changes WHERE item=t.id||':0' AND instr(replacement,?)) ORDER BY id DESC`)
  function search(keyword: string) {
    return candidates.all(keyword, keyword).flatMap(row => {
      const id = Number(row.id)
      const { goal, owner, ownerAgentId } = read(id)
      if (!goal.includes(keyword) && !String(row.goal).includes(keyword)) return []
      return [{ id, projectId: row.projectId, goal, owner, ownerAgentId }]
    })
  }

  // The original brief is only for a user-addressed task. Project just the
  // applicable changes, not evidence, team notes, or the source task's brief.
  const original = db.prepare('SELECT goal,context,criteria FROM tasks WHERE id=?')
  function brief(id: number) {
    const row = original.get(id)
    if (!row) throw Error('找不到工作 #' + id)
    const { goal, criteria, owner, ownerAgentId, requirements } = read(id)
    const changes = requirements.filter(item => item.decision).map(({ key, sourceId, original, text, decision }) =>
      ({ key, sourceId, original, text, decision }))
    return { id, goal, criteria, owner, ownerAgentId, context: row.context,
      original: { goal: row.goal, criteria: row.criteria }, changes }
  }
  function progress(id: number) {
    const task = taskSummary(id)!
    const { phase, description } = progressOf(task)
    return { phase, next: description, deliveryIds: deliveries(task).map(r => r.id) }
  }
  return { read, search, brief, progress }
}
