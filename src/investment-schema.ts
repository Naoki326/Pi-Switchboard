import { Type } from 'typebox'

export const timingFields = {
  urgency: Type.Union([Type.Literal('unblock'), Type.Literal('commitment'), Type.Literal('background')]),
  reason: Type.String({ pattern: '\\S', maxLength: 1000 }),
  deferUntil: Type.Optional(Type.String({ format: 'date-time' })),
}

export const investment = Type.Object({
  account: Type.String({ pattern: '\\S', maxLength: 160, description: '由代理选定的稳定事业或承诺标识。拆单沿用同一标识，同项目的不同事业可分开。' }),
  ...timingFields,
}, { additionalProperties: false, description: '代理安排投入，说明先后理由、推迟事项和最迟时机。解阻用 unblock，普通承诺用 commitment，可借闲用 background。' })
