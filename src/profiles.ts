import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Express } from 'express'
import { Type } from 'typebox'
import { Value } from 'typebox/value'
import type { Agent } from './model.ts'
import { overlay, selected, type MemberProfile, type Performer } from './choices.ts'
import { thinkingLevel } from './capabilities.ts'

const text = Type.String({ pattern: '\\S' })
const model = Type.Object({ provider: text, model: text }, { additionalProperties: false })
const options = Type.Object({
  thinking: Type.Optional(thinkingLevel), retry: Type.Optional(Type.Boolean()), compaction: Type.Optional(Type.Boolean()),
  instructions: Type.Optional(Type.String()), flags: Type.Optional(Type.Record(Type.String(), Type.Boolean())),
}, { additionalProperties: false })
const schema = Type.Object({
  revision: text, model, base: options, defaultPresetId: Type.Union([text, Type.Null()]),
  presets: Type.Array(Type.Object({ id: text, name: text, description: Type.String(), model: Type.Optional(model), options }, { additionalProperties: false })),
}, { additionalProperties: false })

type Stored = Pick<MemberProfile, 'base' | 'presets' | 'defaultPresetId'>
function read(db: DatabaseSync, agentId: number): Stored {
  const row = db.prepare('SELECT data FROM agent_profiles WHERE agentId=?').get(agentId)
  return row ? JSON.parse(String(row.data)) : { base: {}, presets: [], defaultPresetId: null }
}

export function withPresets(db: DatabaseSync, agent: Agent): Agent {
  const { presets, defaultPresetId } = read(db, agent.id)
  if (!presets.length) return agent
  return { ...agent, defaultPresetId, presets: presets.map(({ options, ...info }) => info) }
}

export function performer(db: DatabaseSync, agent: Agent, presetId?: string | null): Performer {
  const profile = read(db, agent.id)
  const id = presetId ?? profile.defaultPresetId ?? 'base'
  const preset = selected(profile, id)
  if (id !== 'base' && !preset) throw Error(`找不到 ${agent.name} 的预设，请重新选择`)
  return { ...agent, ...preset?.model, choice: { id, name: preset?.name ?? '成员基础', options: overlay(profile.base, preset?.options) } }
}

const replySettings = Type.Object({ model: Type.Optional(model), thinking: Type.Optional(thinkingLevel) }, { additionalProperties: false })

export function replyPerformer(db: DatabaseSync, agent: Agent, preset: string | undefined, overrides: unknown) {
  const member = performer(db, agent, preset)
  if (overrides === undefined) return member
  if (!Value.Check(replySettings, overrides)) throw Error('请核对本次回复的模型与思考强度')
  if (overrides.thinking) member.choice!.options.thinking = overrides.thinking
  return { ...member, ...overrides.model }
}

export function mountProfiles(app: Express, db: DatabaseSync, transaction: <T>(write: () => T) => T) {
  function current(id: number): MemberProfile {
    const agent = db.prepare('SELECT provider,model FROM active_agents WHERE id=?').get(id)
    if (!agent) throw Error('找不到这位成员')
    const value = { model: { provider: String(agent.provider), model: String(agent.model) }, ...read(db, id) }
    return { ...value, revision: createHash('sha256').update(JSON.stringify(value)).digest('hex') }
  }
  const path = '/api/agents/:id/profile'
  app.get(path, (req, res) => res.json(current(Number(req.params.id))))
  app.post(path, (req, res) => {
    const id = Number(req.params.id)
    if (!Value.Check(schema, req.body)) throw Error('请检查模型、成员能力和预设名称')
    const { revision, model, base, presets, defaultPresetId } = req.body
    if (current(id).revision !== revision) return res.status(409).send('成员配置已变更，请重新打开再编辑')
    const ids = new Set(presets.map(p => p.id))
    if (ids.has('base') || ids.size !== presets.length) throw Error('预设编号冲突')
    if (defaultPresetId && !ids.has(defaultPresetId)) throw Error('请选择该成员的默认预设')
    transaction(() => {
      db.prepare('UPDATE agents SET provider=?,model=? WHERE id=?').run(model.provider, model.model, id)
      db.prepare(`INSERT INTO agent_profiles(agentId,data) VALUES (?,?)
        ON CONFLICT(agentId) DO UPDATE SET data=excluded.data`).run(id, JSON.stringify({ base, presets, defaultPresetId }))
    })
    res.json(current(id))
  })
}
