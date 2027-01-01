import type { DatabaseSync } from 'node:sqlite'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { matchesReference, references } from './mail-references.ts'

const selection = Type.Object({
  section: Type.Union([
    Type.Literal('delivery'), Type.Literal('requirements'), Type.Literal('blackboard'),
    Type.Literal('code'), Type.Literal('overview'),
  ]),
  start: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  sourceLabel: Type.String({ pattern: '\\S', maxLength: 120 }),
  excerpt: Type.String({ pattern: '\\S', maxLength: 600 }),
}, { additionalProperties: false })
const context = Type.Union([
  Type.Object({ references, taskId: Type.Optional(Type.Never()), runId: Type.Optional(Type.Never()), selection: Type.Optional(Type.Never()) }, { additionalProperties: false }),
  Type.Object({
    taskId: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    runId: Type.Optional(Type.String({ pattern: '\\S' })),
    selection: Type.Optional(selection),
  }, { additionalProperties: false }),
  Type.Object({
    taskId: Type.Optional(Type.Never()), runId: Type.Optional(Type.Never()), selection,
  }, { additionalProperties: false }),
])
export type MailSelection = Static<typeof selection>
export type MailContext = Static<typeof context> & { references?: Static<typeof references> }

export function isMailContext(db: DatabaseSync, value: unknown, goal?: (id: number) => string): value is MailContext {
  if (!Value.Check(context, value)) return false
  if ('references' in value) {
    try { return value.references.every(ref => matchesReference(db, ref, goal)) }
    catch { return false }
  }
  const { taskId, runId, selection } = value
  if (selection?.start !== undefined) {
    return !!taskId && !!runId && selection.section === 'delivery' && matchesReference(db, {
      kind: 'evidence', taskId, runId, part: 'output', start: selection.start, excerpt: selection.excerpt,
    })
  }
  if (taskId === undefined) return true
  if (runId === undefined) return !!db.prepare('SELECT 1 FROM tasks WHERE id=?').get(taskId)
  return !!db.prepare('SELECT 1 FROM deliveries WHERE taskId=? AND id=? AND agentId IS NOT NULL').get(taskId, runId)
}
