export const maxArtifactDepth = 32

export type Asset = {
  id: string
  mediaType: string
  byteLength: number
  digest: string
  caption: string
  relation: 'work' | 'attachment' | 'reference' | 'evidence'
}

type Source = { id: string; digest: string; startLine: number; endLine: number }
export type Block = { id: string } & (
  | { kind: 'text' | 'markdown' | 'table' | 'diagram'; text: string }
  | { kind: 'code'; text: string; language?: string }
  | { kind: 'media' | 'file'; assetId: string; name: string }
)
export type Section = { id: string; title: string; blocks: Block[]; parentId?: string; order?: number; source?: Source }
type Range = { kind: 'text' | 'code'; startLine: number; endLine: number } | { kind: 'asset'; assetId: string }
export type Target = { sectionId: string } & ({ blockId?: never; range?: never } | { blockId: string; range?: Range })
export type Anchor = Target & { runId: string }
type Topic = { name: string; id?: string; ref?: string; target?: Target; children: Topic[] }
type Projection = {
  schema: string
  schemaVersion: number
  anchors: Target[]
  dataRef: { sectionId: string; blockId: string } | { assetId: string }
  preferredView?: string
}
export type ArtifactDraft = {
  formatVersion: 1
  title: string
  sections: Section[]
  assets: Asset[]
  summary?: { text: string; target: Target }[]
  map?: Topic
  projections?: Projection[]
  basis?: ({ runId: string; digest: string } | { assetId: string })[]
}

type ErrorCode = 'shape' | 'version' | 'limit' | 'duplicate' | 'reference' | 'range'
export class ArtifactError extends Error {
  code: ErrorCode
  path: string
  constructor(path: string, code: ErrorCode, reason: string) {
    super(`${path}: ${reason}`)
    this.code = code
    this.path = path
  }
}

function fail(path: string, code: ErrorCode, reason: string): never {
  throw new ArtifactError(path, code, reason)
}

function object(value: unknown, path: string, fields: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail(path, 'shape', '需要 JSON 对象')
  const allowed = fields.split(' ')
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(`${path}.${key}`, 'shape', '未知字段')
  return value as Record<string, unknown>
}

function list<T>(value: unknown, path: string, read: (entry: unknown, path: string) => T, required = false): T[] {
  if (!Array.isArray(value) || (required && !value.length)) fail(path, 'shape', required ? '需要非空数组' : '需要数组')
  return Array.from(value, (item, i) => read(item, `${path}[${i}]`))
}

function text(value: unknown, path: string) {
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed()) fail(path, 'shape', '需要非空 Unicode 字符串')
  return value
}

function id(value: unknown, path: string) {
  const key = text(value, path)
  if (!/^[\p{L}\p{N}_-][\p{L}\p{N}\p{M}_.-]{0,127}$/u.test(key)) fail(path, 'shape', '需要本地标识，不能使用路径或链接')
  return key
}

function unique(value: unknown, path: string, seen: Set<string>) {
  const key = id(value, path)
  if (seen.has(key)) fail(path, 'duplicate', '标识重复')
  seen.add(key)
  return key
}

function digest(value: unknown, path: string) {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) fail(path, 'shape', '需要 64 位小写 SHA-256')
  return value
}

function integer(value: unknown, path: string, min = 1) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) fail(path, 'shape', `需要不小于 ${min} 的安全整数`)
  return value
}

function lines(row: Record<string, unknown>, path: string, max = Number.MAX_SAFE_INTEGER) {
  const startLine = integer(row.startLine, `${path}.startLine`)
  const endLine = integer(row.endLine, `${path}.endLine`)
  if (endLine < startLine || endLine > max) fail(`${path}.endLine`, 'range', '结束行超出范围')
  return { startLine, endLine }
}

const MiB = 1024 * 1024
function checkSize(value: unknown) {
  let encoded: string
  try { encoded = JSON.stringify(value) } catch { fail('$', 'shape', '需要可序列化的 JSON') }
  if (encoded.length > 2 * MiB || new TextEncoder().encode(encoded).length > 2 * MiB)
    fail('$', 'limit', '清单超过 2 MiB，请将大段内容拆为固定资源')
}

export function parseArtifact(value: unknown): ArtifactDraft {
  return parse(value)
}

export function readArtifactDraft(value: unknown) {
  const warnings: ArtifactError[] = []
  return { draft: parse(value, warnings), warnings }
}

function parse(value: unknown, warnings?: ArtifactError[]): ArtifactDraft {
  function optional<T>(read: () => T): T | undefined {
    try { return read() } catch (error) {
      if (!warnings || !(error instanceof ArtifactError)) throw error
      warnings.push(error)
    }
  }
  function hints<T>(value: unknown, path: string, read: (item: unknown, path: string) => T) {
    return optional(() => list(value, path, (item, p) => optional(() => read(item, p)))
      .filter((entry): entry is T => entry !== undefined))
  }
  const root = object(value, '$', 'formatVersion title sections assets summary map projections basis')
  if (root.formatVersion !== 1) fail('$.formatVersion', 'version', '仅支持作品格式 1')
  checkSize(root)
  const assetIds = new Set<string>()
  let bytes = 0
  const assets = list(root.assets, '$.assets', (item, p): Asset => {
    const a = object(item, p, 'id mediaType byteLength digest caption relation')
    const mediaType = text(a.mediaType, `${p}.mediaType`)
    if (!/^[\w.+-]+\/[\w.+-]+$/.test(mediaType)) fail(`${p}.mediaType`, 'shape', '需要媒体类型')
    const byteLength = integer(a.byteLength, `${p}.byteLength`, 0)
    bytes += byteLength
    if (byteLength > 32 * MiB || bytes > 256 * MiB) fail(`${p}.byteLength`, 'limit', '单件限 32 MiB，总计 256 MiB，请拆分资源或交付')
    const relation = a.relation
    if (relation !== 'work' && relation !== 'attachment' && relation !== 'reference' && relation !== 'evidence')
      fail(`${p}.relation`, 'shape', '未知资源关系')
    return { id: unique(a.id, `${p}.id`, assetIds), mediaType: mediaType.toLowerCase(), byteLength,
      digest: digest(a.digest, `${p}.digest`), caption: text(a.caption, `${p}.caption`), relation }
  })
  function assetRef(value: unknown, path: string) {
    const key = id(value, path)
    if (!assetIds.has(key)) fail(path, 'reference', '本稿没有此资源')
    return key
  }
  function block(item: unknown, p: string, seen: Set<string>): Block {
    const b = object(item, p, 'id kind text language assetId name')
    const key = unique(b.id, `${p}.id`, seen)
    const kind = b.kind
    if (kind === 'file' || kind === 'media') {
      object(b, p, 'id kind assetId name')
      return { id: key, kind, assetId: assetRef(b.assetId, `${p}.assetId`), name: text(b.name, `${p}.name`) }
    }
    if (kind !== 'text' && kind !== 'markdown' && kind !== 'table' && kind !== 'diagram' && kind !== 'code')
      fail(`${p}.kind`, 'shape', '需要通用可读块')
    object(b, p, kind === 'code' ? 'id kind text language' : 'id kind text')
    const body = text(b.text, `${p}.text`)
    if (kind === 'code' && 'language' in b) return { id: key, kind, text: body, language: text(b.language, `${p}.language`) }
    return { id: key, kind, text: body }
  }
  const sectionIds = new Set<string>()
  const index = new Map<string, Map<string, Block>>()
  const sections = list(root.sections, '$.sections', (item, p): Section => {
    const s = object(item, p, 'id title blocks parentId order source')
    const key = unique(s.id, `${p}.id`, sectionIds)
    const seen = new Set<string>()
    const blocks = list(s.blocks, `${p}.blocks`, (b, path) => block(b, path, seen), true)
    index.set(key, new Map(blocks.map(b => [b.id, b])))
    const section: Section = { id: key, title: text(s.title, `${p}.title`), blocks }
    if ('parentId' in s) section.parentId = id(s.parentId, `${p}.parentId`)
    if ('order' in s) section.order = integer(s.order, `${p}.order`, 0)
    if ('source' in s) {
      const source = object(s.source, `${p}.source`, 'id digest startLine endLine')
      section.source = { id: id(source.id, `${p}.source.id`), digest: digest(source.digest, `${p}.source.digest`), ...lines(source, `${p}.source`) }
    }
    return section
  }, true)
  const parents = new Map(sections.map(s => [s.id, s.parentId]))
  sections.forEach(({ id, parentId }, i) => {
    const path = `$.sections[${i}].parentId`
    const visited = new Set([id])
    for (let next = parentId; next; next = parents.get(next)) {
      if (!parents.has(next) || visited.has(next)) fail(path, 'reference', '父级缺失或成环')
      if (visited.size >= maxArtifactDepth) fail(path, 'limit', `请将区块层级拆到 ${maxArtifactDepth} 层以内`)
      visited.add(next)
    }
  })

  const counts = new Map<Block, number>()
  function target(item: unknown, p: string): Target {
    const t = object(item, p, 'sectionId blockId range')
    const sectionId = id(t.sectionId, `${p}.sectionId`)
    const blocks = index.get(sectionId)
    if (!blocks) fail(`${p}.sectionId`, 'reference', '本稿没有此区块')
    if (!('blockId' in t) && !('range' in t)) return { sectionId }
    const blockId = id(t.blockId, `${p}.blockId`)
    const b = blocks.get(blockId)
    if (!b) fail(`${p}.blockId`, 'reference', '区块中没有此块')
    if (!('range' in t)) return { sectionId, blockId }
    const path = `${p}.range`
    if ('assetId' in b) {
      const r = object(t.range, path, 'kind assetId')
      if (r.kind !== 'asset') fail(`${path}.kind`, 'range', '应指向资源')
      if (r.assetId !== b.assetId) fail(`${path}.assetId`, 'reference', '资源与块不符')
      return { sectionId, blockId, range: { kind: 'asset', assetId: b.assetId } }
    }
    const r = object(t.range, path, 'kind startLine endLine')
    const kind = b.kind === 'code' ? 'code' : 'text'
    if (r.kind !== kind) fail(`${path}.kind`, 'range', '范围与正文类型不符')
    const count = counts.get(b) ?? b.text.split(/\r\n?|\n/).length
    counts.set(b, count)
    return { sectionId, blockId, range: { kind, ...lines(r, path, count) } }
  }
  const topicIds = new Set<string>()
  let addedChildren = false
  function topic(item: unknown, p: string, depth: number): Topic {
    if (depth > maxArtifactDepth) fail(p, 'limit', `请将导图拆到 ${maxArtifactDepth} 层以内`)
    const node = object(item, p, 'name id ref target children')
    const result: Topic = { name: text(node.name, `${p}.name`), children: [] }
    if ('id' in node) result.id = unique(node.id, `${p}.id`, topicIds)
    if ('ref' in node) result.ref = text(node.ref, `${p}.ref`)
    if ('target' in node) {
      const link = optional(() => target(node.target, `${p}.target`))
      if (link) result.target = link
    }
    if ('children' in node) result.children = hints(node.children, `${p}.children`, (child, path) => topic(child, path, depth + 1)) ?? []
    else addedChildren = true
    return result
  }
  const result: ArtifactDraft = { formatVersion: 1, title: text(root.title, '$.title'), sections, assets }
  if ('summary' in root) {
    const summary = hints(root.summary, '$.summary', (item, p) => {
      const s = object(item, p, 'text target')
      return { text: text(s.text, `${p}.text`), target: target(s.target, `${p}.target`) }
    })
    if (summary) result.summary = summary
  }
  if ('map' in root) {
    const map = optional(() => topic(root.map, '$.map', 1))
    if (map) result.map = map
  }
  if ('basis' in root) result.basis = list(root.basis, '$.basis', (item, p) => {
    const b = object(item, p, 'runId digest assetId')
    if ('assetId' in b) {
      object(b, p, 'assetId')
      return { assetId: assetRef(b.assetId, `${p}.assetId`) }
    }
    return { runId: id(b.runId, `${p}.runId`), digest: digest(b.digest, `${p}.digest`) }
  })
  function projection(item: unknown, p: string): Projection {
    const a = object(item, p, 'schema schemaVersion anchors dataRef preferredView')
    const anchors = list(a.anchors, `${p}.anchors`, target, true)
    const path = `${p}.dataRef`
    const ref = object(a.dataRef, path, 'sectionId blockId assetId')
    let dataRef: Projection['dataRef']
    if ('assetId' in ref) {
      object(ref, path, 'assetId')
      dataRef = { assetId: assetRef(ref.assetId, `${path}.assetId`) }
    } else {
      const { sectionId, blockId } = target(ref, path)
      if (!blockId) fail(`${path}.blockId`, 'reference', '数据必须指向块或资源')
      if (!anchors.some(t => t.sectionId === sectionId)) fail(`${path}.sectionId`, 'reference', '数据不在投影覆盖区块内')
      dataRef = { sectionId, blockId }
    }
    const projection: Projection = { schema: text(a.schema, `${p}.schema`), schemaVersion: integer(a.schemaVersion, `${p}.schemaVersion`), anchors, dataRef }
    if ('preferredView' in a) projection.preferredView = id(a.preferredView, `${p}.preferredView`)
    return projection
  }
  if ('projections' in root) {
    const projections = hints(root.projections, '$.projections', projection)
    if (projections) result.projections = projections
  }
  if (addedChildren) checkSize(result)
  return result
}
