import { Type } from 'typebox'

const text = Type.String({ pattern: '\\S' })
const action = { id: text, text, next: Type.Optional(Type.String()) }
export const step = Type.Union([
  Type.Object({ ...action, kind: Type.Literal('agent'), agentId: Type.Integer(), presetId: Type.Optional(text) }, { additionalProperties: false }),
  Type.Object({ ...action, kind: Type.Literal('confirm') }, { additionalProperties: false }),
  Type.Object({ id: text, kind: Type.Literal('branch'), field: Type.String(), equals: Type.String(), yes: Type.String(), no: Type.String() }, { additionalProperties: false }),
])
export const workflowSchema = Type.Object({ name: text, goal: text, enabled: Type.Boolean(), steps: Type.Array(step, { minItems: 1 }) })

const triggerSchema = Type.Union([
  Type.Object({ kind: Type.Literal('webhook'), field: Type.String(), equals: Type.String() }, { additionalProperties: false }),
  Type.Object({ kind: Type.Literal('timer'), start: text, every: Type.Union([Type.Null(), Type.Integer({ minimum: 1 })]) }, { additionalProperties: false }),
])
export const sourceSchema = Type.Object({ name: text, enabled: Type.Boolean(), goal: text,
  workflowId: Type.Optional(Type.Union([Type.Null(), Type.Integer()])),
  projectId: Type.Union([Type.Null(), Type.Integer()]), trigger: triggerSchema }, { additionalProperties: false })
