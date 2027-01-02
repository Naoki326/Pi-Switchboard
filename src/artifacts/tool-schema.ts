import { Type } from 'typebox'
import type { ArtifactDraft } from './contract.ts'

const text = Type.String({ minLength: 1 })
const id = Type.String({ minLength: 1, maxLength: 128, description: '本地标识，不是文件路径或网址' })
const digest = Type.String({ pattern: '^[a-f0-9]{64}$', description: 'SHA-256 小写十六进制' })
const positive = Type.Integer({ minimum: 1 })
const lines = { startLine: positive, endLine: positive }
const range = Type.Union([
  Type.Object({ kind: Type.Union([Type.Literal('text'), Type.Literal('code')]), ...lines }),
  Type.Object({ kind: Type.Literal('asset'), assetId: id }),
])
const blockRef = Type.Object({ sectionId: id, blockId: id })
const assetRef = Type.Object({ assetId: id })
const target = Type.Object({ sectionId: id, blockId: Type.Optional(id), range: Type.Optional(range) })
const block = Type.Union([
  Type.Object({ id, kind: Type.Union([Type.Literal('text'), Type.Literal('markdown'), Type.Literal('table'), Type.Literal('diagram')]), text }),
  Type.Object({ id, kind: Type.Literal('code'), text, language: Type.Optional(text) }),
  Type.Object({ id, kind: Type.Union([Type.Literal('media'), Type.Literal('file')]), assetId: id, name: text }),
])
const topic = Type.Object({ name: text, id: Type.Optional(id), ref: Type.Optional(text), target: Type.Optional(target),
  children: Type.Optional(Type.Array(Type.Unsafe({ $ref: '#/$defs/topic' }))) })

const draft = Type.Object({
  formatVersion: Type.Literal(1), title: text,
  sections: Type.Array(Type.Object({ id, title: text, blocks: Type.Array(block, { minItems: 1 }),
    parentId: Type.Optional(id), order: Type.Optional(Type.Integer({ minimum: 0 })),
    source: Type.Optional(Type.Object({ id, digest, ...lines })) }), { minItems: 1 }),
  assets: Type.Array(Type.Object({ id, mediaType: text, byteLength: Type.Integer({ minimum: 0 }), digest, caption: text,
    relation: Type.Union([Type.Literal('work'), Type.Literal('attachment'), Type.Literal('reference'), Type.Literal('evidence')]) })),
  summary: Type.Optional(Type.Array(Type.Object({ text, target }))),
  map: Type.Optional(Type.Unsafe<ArtifactDraft['map']>({ $ref: '#/$defs/topic' })),
  projections: Type.Optional(Type.Array(Type.Object({ schema: text, schemaVersion: positive,
    anchors: Type.Array(target, { minItems: 1 }), dataRef: Type.Union([blockRef, assetRef]), preferredView: Type.Optional(id) }))),
  basis: Type.Optional(Type.Array(Type.Union([Type.Object({ runId: id, digest }), assetRef]))),
})

export const draftInput = Type.Object({ draft,
  paths: Type.Optional(Type.Record(Type.String(), Type.String(), { description: '资源 ID 对应到当前副本的相对路径' })),
}, { $defs: { topic } })

export const checkViewInput = Type.Object({ draft, viewId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })) },
  { $defs: { topic } })
