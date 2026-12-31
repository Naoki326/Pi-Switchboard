import type { DatabaseSync } from 'node:sqlite'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'

const selection = Type.Object({
  section: Type.Union([
    Type.Literal('delivery'), Type.Literal('requirements'), Type.Literal('blackboard'),
    Type.Literal('code'), Type.Literal('overview'),
  ]),
  sourceLabel: Type.String({ pattern: '\\S', maxLength: 120 }),
  excerpt: Type.String({ pattern: '\\S', maxLength: 600 }),
}, { additionalProperties: false })
const context = Type.Union([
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
export type MailContext = Static<typeof context>

export function isMailContext(db: DatabaseSync, value: unknown): value is MailContext {
  if (!Value.Check(context, value)) return false
  const { taskId, runId } = value
  if (taskId === undefined) return true
  if (runId === undefined) return !!db.prepare('SELECT 1 FROM tasks WHERE id=?').get(taskId)
  return !!db.prepare('SELECT 1 FROM deliveries WHERE taskId=? AND id=? AND agentId IS NOT NULL').get(taskId, runId)
}
