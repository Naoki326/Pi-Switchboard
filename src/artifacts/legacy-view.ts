import type { ArtifactDraft } from './contract.ts'
import { jsonContainer } from './legacy.ts'
import type { LegacyJson } from './view-package.ts'

// Reuse the original JSON nodes: a plugin selection must resolve in the unmodified report.
export function legacyInput(draft: ArtifactDraft, rule: LegacyJson) {
  const [root] = draft.sections
  const source = jsonContainer(root)?.text
  if (!source || !source.startsWith('{') || Buffer.byteLength(source) > 512 * 1024) return
  const projection = JSON.parse(source)
  const keys = new Map<string, Set<string>>()
  for (const section of draft.sections) {
    if (!section.parentId) continue
    let fields = keys.get(section.parentId)
    if (!fields) keys.set(section.parentId, fields = new Set())
    if (fields.has(section.title)) return
    fields.add(section.title)
  }
  for (const [key, type] of Object.entries(rule.required)) {
    if (!Object.hasOwn(projection, key)) return
    if (type === 'array' ? !Array.isArray(projection[key]) : typeof projection[key] !== type) return
  }
  const parts = projection[rule.array]
  if (!Object.hasOwn(projection, rule.array) || !Array.isArray(parts) || !parts.length || parts.length > 256 ||
    parts.some(s => typeof s !== 'string' || !s.trim())) return
  const parent = draft.sections.find(s => s.parentId === root.id && s.title === rule.array)
  if (!parent) return
  const rows = draft.sections.filter(s => s.parentId === parent.id)
  if (rows.length !== parts.length) return
  return { projection, anchors: rows.map(s => ({ sectionId: s.id, blockId: s.blocks[0].id })) }
}
