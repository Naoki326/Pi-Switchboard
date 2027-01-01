import { Type, type Static } from 'typebox'
import { investment } from './investment-schema.ts'

const id = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
const ids = Type.Array(id, { uniqueItems: true })
export const brief = Type.Object({
  goal: Type.String({ pattern: '\\S', maxLength: 240 }),
  context: Type.String({ maxLength: 2000 }),
  criteria: Type.String({ pattern: '\\S', maxLength: 1600 }),
  projectId: Type.Union([id, Type.Null()]), ownerAgentId: id,
  participantIds: ids, consultantIds: ids,
  investment: Type.Optional(investment),
  mode: Type.Union([Type.Literal('start'), Type.Literal('record')]),
  presetId: Type.Optional(Type.String({ pattern: '\\S' })),
}, { additionalProperties: false })
export type Brief = Static<typeof brief>
