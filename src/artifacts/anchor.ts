import type { DatabaseSync } from 'node:sqlite'
import type { Anchor, Section } from './contract.ts'
import { artifactFor } from './routes.ts'

function invalid(): never { throw Error('所选片段不属于这份交付或范围已失效，请重新选择。') }

function fields(value: unknown, keys: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k))) invalid()
  return value as Record<string, unknown>
}

function clip(text: string, limit: number) {
  return text.length <= limit ? text : text.slice(0, limit).toWellFormed() + '…（节选）'
}

export function resolveAnchor(db: DatabaseSync, taskId: number, runId: string, value: unknown) {
  const raw = fields(value, ['runId', 'sectionId', 'blockId', 'range'])
  if (raw.runId !== runId) invalid()
  const art = artifactFor(db, runId)
  if (!art || art.taskId !== taskId) invalid()
  const { sections, assets } = art.draft
  const section = sections.find(s => s.id === raw.sectionId)
  if (!section) invalid()
  const base = { runId, sectionId: section.id }
  const block = section.blocks.find(b => b.id === raw.blockId)
  if (raw.blockId !== undefined && !block) invalid()
  let anchor: Anchor = block ? { ...base, blockId: block.id } : base
  const material = (s: Section) => s.blocks.map(b => 'text' in b ? b.text : b.name).join('\n')
  let excerpt: string
  if (raw.range !== undefined && !block) invalid()
  if (!block) {
    excerpt = material(section)
    // Legacy JSON containers carry a label, not their values. Include the actual nested fields.
    if (art.kind === 'legacy' && (excerpt === '对象' || excerpt === '数组')) {
      const parents = new Set([section.id])
      for (const child of sections.slice(sections.indexOf(section) + 1)) {
        if (!child.parentId || !parents.has(child.parentId) || excerpt.length >= 4096) break
        parents.add(child.id)
        excerpt += `\n${child.title}: ${material(child)}`
      }
    }
  } else if ('assetId' in block) {
    if (raw.range !== undefined) {
      const range = fields(raw.range, ['kind', 'assetId'])
      if (range.kind !== 'asset' || range.assetId !== block.assetId) invalid()
      anchor = { ...base, blockId: block.id, range: { kind: 'asset', assetId: block.assetId } }
    }
    excerpt = `${block.name} · ${assets.find(a => a.id === block.assetId)?.caption ?? ''}`
  } else if (raw.range === undefined) excerpt = block.text
  else {
    const { kind, startLine, endLine } = fields(raw.range, ['kind', 'startLine', 'endLine'])
    const lines = block.text.split(/\r\n?|\n/)
    if ((kind !== 'text' && kind !== 'code') || kind !== (block.kind === 'code' ? 'code' : 'text') ||
        typeof startLine !== 'number' || !Number.isSafeInteger(startLine) || startLine < 1 ||
        typeof endLine !== 'number' || !Number.isSafeInteger(endLine) || endLine < startLine || endLine > lines.length) invalid()
    anchor = { ...base, blockId: block.id, range: { kind, startLine, endLine } }
    excerpt = lines.slice(startLine - 1, endLine).join('\n')
  }
  return { anchor, title: clip(section.title, 160), excerpt: clip(excerpt, 4096),
    index: clip(sections.slice(0, 40).map(s => `${s.id}: ${clip(s.title, 80)}`).join('\n'), 2048) }
}
