import { readArtifactSource } from '../../web/artifact.ts'
import { maxArtifactDepth, type ArtifactDraft, type Block, type Section } from './contract.ts'

// Keep offsets out of the wire format. Only slice the selected subtree, not every ancestor.
const container = Symbol('JSON container')
type LegacySection = Section & { [container]?: { source: string; start: number; end: number; endSection: number } }

export function jsonContainer(section: LegacySection) {
  const span = section[container]
  if (span) return { text: span.source.slice(span.start, span.end), endSection: span.endSection }
}

const localId = /^[\p{L}\p{N}_-][\p{L}\p{N}\p{M}_.-]{0,127}$/u
const breaks = /\r\n?|\n/g

type Topic = NonNullable<ArtifactDraft['map']>
function nativeMap(value: unknown, ids = new Set<string>(), depth = 1): Topic | undefined {
  if (!value || typeof value !== 'object' || depth > maxArtifactDepth) return
  const { name, id, ref, children = [] } = value as Record<string, unknown>
  if (typeof name !== 'string' || !name.trim() || !name.isWellFormed() || !Array.isArray(children)) return
  const node: Topic = { name, children: [] }
  if (typeof id === 'string' && localId.test(id) && !ids.has(id)) {
    ids.add(id)
    node.id = id
  }
  const link = Array.isArray(ref) && ref.length === 1 ? ref[0] : ref
  if (typeof link === 'string' && link.trim() && link.isWellFormed()) node.ref = link
  for (const child of children) {
    const topic = nativeMap(child, ids, depth + 1)
    if (!topic) return
    node.children.push(topic)
  }
  return node
}

export function legacyArtifact(runId: string, output: string, title: string, digest?: string): ArtifactDraft | undefined {
  if (!output.trim()) return
  const sections: Section[] = []
  const draft: ArtifactDraft = { formatVersion: 1, title: title.trim() || '原报告', sections, assets: [] }
  const lines = output.match(/[^\r\n]*(?:\r\n?|\n)|[^\r\n]+$/g)!
  function add(label: string, startLine: number, endLine: number, kind: 'text' | 'markdown' | 'code' | 'diagram', text: string, parentId?: string) {
    const id = `legacy-${runId}-L${startLine}-${sections.length}`
    const block: Block = { id: `${id}-body`, kind, text }
    const section: Section = { id, title: label, blocks: [block] }
    if (digest) section.source = { id: runId, digest, startLine, endLine }
    if (parentId) section.parentId = parentId
    sections.push(section)
    return section
  }
  const { artifact, json } = readArtifactSource(output)
  if (artifact.kind === 'markdown') {
    const { headings } = artifact
    const introEnd = (headings[0]?.line ?? lines.length + 1) - 1
    const intro = lines.slice(0, introEnd).join('')
    if (intro.trim()) add(draft.title, 1, introEnd, 'markdown', intro)
    const parents: { depth: number; id: string }[] = []
    for (const [i, heading] of headings.entries()) {
      while (parents.length && parents.at(-1)!.depth >= heading.depth) parents.pop()
      const end = (headings[i + 1]?.line ?? lines.length + 1) - 1
      const text = lines.slice(heading.line - 1, end).join('')
      const { id } = add(heading.title, heading.line, end, 'markdown', text, parents.at(-1)?.id)
      parents.push({ depth: heading.depth, id })
    }
  } else if (artifact.kind === 'plain') {
    add(draft.title, 1, lines.length, 'text', output)
  } else if (artifact.kind === 'visual') {
    add(artifact.visual.title, 1, lines.length, 'diagram', output)
  } else if (json) {
    if (artifact.kind === 'map') {
      const map = nativeMap(json.value)
      if (map) draft.map = map
      add(map?.name ?? draft.title, 1, lines.length, 'diagram', output)
    } else {
      let line = 1 + (output.slice(0, json.offset).match(breaks)?.length ?? 0)
      const stack: { section: LegacySection; index: number; start: number }[] = []
      let key: string | undefined
      const tokens = /\r\n?|\n|"(?:[^"\\]|\\.)*"(?=\s*(:)?)|[{}[\]]|[^\s,:{}[\]"]+/g
      for (const match of json.source.matchAll(tokens)) {
        const token = match[0]
        if (token === '\n' || token.startsWith('\r')) { line++; continue }
        if (token === '}' || token === ']') {
          const { section, start } = stack.pop()!
          if (section.source) section.source.endLine = line
          section[container] = { source: json.source, start, end: match.index + 1, endSection: sections.length }
          continue
        }
        const parent = stack.at(-1)
        if (match[1]) {
          const name: string = token.includes('\\') ? JSON.parse(token) : token.slice(1, -1)
          key = name.trim() && name.isWellFormed() ? name : token
          continue
        }
        if (stack.length >= maxArtifactDepth) {
          sections.length = 0
          break
        }
        const label = parent ? key ?? `[${parent.index++}]` : artifact.kind === 'team' ? '组队提案' : draft.title
        key = undefined
        const text = token === '{' ? '对象' : token === '[' ? '数组' : token
        const section = add(label, line, line, 'text', text, parent?.section.id)
        if (token === '{' || token === '[') stack.push({ section, index: 0, start: match.index })
      }
      add('原件', 1, lines.length, 'code', output)
    }
  }
  return draft
}
