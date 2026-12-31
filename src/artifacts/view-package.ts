import { createHash } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import type { ArtifactDraft } from './contract.ts'

export type Pin = { id: string; version: string; digest: string; default?: boolean }
export type LegacyJson = { array: string; required: Record<string, 'string' | 'number' | 'boolean' | 'array'> }
export type View = Pin & {
  legacyJson?: LegacyJson
  name: string; apiMajor: number; entry: string; requiredFeatures: string[]
  accepts: { schema: string; min: number; max: number }[]
}
export const packageLimit = 512 * 1024
export const moduleDigest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

export class ViewPackageError extends Error {}

function check(condition: unknown, field: string): asserts condition {
  if (!condition) throw new ViewPackageError(`视图包 ${field} 无效`)
}
function json(bytes: Buffer) {
  check(bytes.length <= packageLimit && isUtf8(bytes), 'UTF-8 / 512 KiB')
  return JSON.parse(bytes.toString())
}
function fields(value: unknown, names: string) {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => names.split(' ').includes(k))
}
const text = (s: unknown) => typeof s === 'string' && s.trim() && s.length <= 128

export function parseViewIndex(bytes: Buffer): Pin[] {
  const index = json(bytes)
  check(fields(index, 'views') && Array.isArray(index.views) && index.views.length <= 128, 'index.views')
  const ids = new Set<string>()
  for (const pin of index.views) {
    check(fields(pin, 'id version digest default') && text(pin.id) && /^[a-zA-Z0-9][\w-]{0,63}$/.test(pin.id) && !ids.has(pin.id), 'index.id')
    ids.add(pin.id)
    check(text(pin.version) && /^\d+\.\d+\.\d+$/.test(pin.version) && typeof pin.digest === 'string' && /^[a-f0-9]{64}$/.test(pin.digest), 'version / digest')
    check(pin.default === undefined || typeof pin.default === 'boolean', 'default')
  }
  return index.views
}

export function parseViewManifest(pin: Pin, bytes: Buffer): View {
  const m = json(bytes)
  check(fields(m, 'id name version apiMajor accepts entry digest requiredFeatures legacyJson') && m.id === pin.id && m.version === pin.version && m.digest === pin.digest, 'manifest / index')
  check(text(m.name) && Number.isSafeInteger(m.apiMajor) && m.apiMajor > 0, 'name / apiMajor')
  check(text(m.entry) && /^[\w-]+\.m?js$/.test(m.entry), 'entry')
  check(Array.isArray(m.requiredFeatures) && m.requiredFeatures.every(text), 'requiredFeatures')
  check(Array.isArray(m.accepts) && m.accepts.length && m.accepts.length <= 32, 'accepts')
  for (const a of m.accepts) check(fields(a, 'schema min max') && text(a.schema) && Number.isSafeInteger(a.min) && Number.isSafeInteger(a.max) && a.min >= 1 && a.max >= a.min, 'accepts.schema / min / max')
  if (m.legacyJson !== undefined) {
    const rule = m.legacyJson
    check(fields(rule, 'array required') && text(rule.array) && rule.required &&
      typeof rule.required === 'object' && !Array.isArray(rule.required), 'legacyJson')
    const keys = Object.keys(rule.required)
    check(keys.length > 0 && keys.length <= 32 && !keys.includes(rule.array) &&
      keys.every(key => text(key) && ['string', 'number', 'boolean', 'array'].includes(rule.required[key])), 'legacyJson.required')
  }
  return { ...m, ...pin }
}

// Parse JavaScript as data. Never import, link or evaluate a project module.
export async function validateViewPackage(pin: Pin, manifest: Buffer, module: Buffer) {
  const view = parseViewManifest(pin, manifest)
  check(manifest.length + module.length <= packageLimit && isUtf8(module) && moduleDigest(module) === view.digest, '512 KiB / digest')
  const { default: ts } = await import('typescript')
  const file = ts.createSourceFile('view.js', module.toString(), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
  check(!(file as typeof file & { parseDiagnostics: unknown[] }).parseDiagnostics.length, 'JavaScript')
  const functions = new Set<string>(), exported = new Map<string, string>()
  function visit(node: import('typescript').Node) {
    check(node.kind !== ts.SyntaxKind.ImportKeyword && !ts.isImportDeclaration(node) && !ts.isImportEqualsDeclaration(node), '单文件模块')
    if (ts.isExportDeclaration(node)) {
      check(!node.moduleSpecifier && node.exportClause && ts.isNamedExports(node.exportClause), 'export')
      for (const e of node.exportClause.elements) exported.set(e.name.text, (e.propertyName ?? e.name).text)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  for (const s of file.statements) {
    const names: string[] = []
    if (ts.isFunctionDeclaration(s) && s.body && s.name) names.push(s.name.text)
    if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) names.push(d.name.text)
    }
    for (const name of names) {
      functions.add(name)
      if (ts.canHaveModifiers(s) && ts.getModifiers(s)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) && !ts.getModifiers(s)?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) exported.set(name, name)
    }
  }
  for (const name of ['mount', 'update', 'dispose']) check(functions.has(exported.get(name) ?? ''), `export ${name}`)
  return view
}

type Projection = NonNullable<ArtifactDraft['projections']>[number]

function viewMismatch(view: View, { schema, schemaVersion }: Projection) {
  if (view.apiMajor !== 1) return '请适配 apiMajor 1'
  if (view.requiredFeatures.length) return '宿主不支持 requiredFeatures，请提供不依赖这些能力的实现'
  if (!view.accepts.some(a => a.schema === schema && a.min <= schemaVersion && schemaVersion <= a.max))
    return '请核对 accepts 的 schema 和 min/max，验证样本后再扩展范围'
}

export function matchViews<T extends View>(views: T[], projections: ArtifactDraft['projections'] = []) {
  const matches = projections.map((item, projection) => {
    const { preferredView } = item
    const ids = views.filter(v => !viewMismatch(v, item))
    const defaults = ids.filter(v => v.default)
    const selected = ids.find(v => v.id === preferredView) ?? (defaults.length === 1 ? defaults[0] : ids.length === 1 ? ids[0] : undefined)
    return { projection, ids: ids.map(v => v.id), selected: selected?.id ?? null }
  })
  const allowed = new Set(matches.flatMap(m => m.ids))
  return { views: views.filter(v => allowed.has(v.id)), matches }
}

function projectionIssue(draft: ArtifactDraft, { dataRef: ref }: Projection) {
  if ('assetId' in ref) {
    const asset = draft.assets.find(a => a.id === ref.assetId)!
    if (asset.byteLength > 2 * 1024 * 1024 || !(asset.mediaType === 'application/json' || asset.mediaType.startsWith('text/')))
      return 'dataRef 请引用不超过 2 MiB 的文本或 JSON 资源'
  } else {
    const section = draft.sections.find(s => s.id === ref.sectionId)!
    const block = section.blocks.find(b => b.id === ref.blockId)!
    if (!('text' in block)) return 'dataRef 请引用文本块，引用附件用 assetId'
  }
}

export function viewReport(views: View[], draft: ArtifactDraft, viewId?: string) {
  const projections = draft.projections ?? []
  if (projections.length > 128) throw Error('请将检查样本拆至每次最多 128 个投影')
  const { matches } = matchViews(views, projections)
  return matches.map(match => {
    const item = projections[match.projection]
    const requested = viewId ?? item.preferredView
    const view = views.find(v => v.id === requested)
    let issue = projectionIssue(draft, item)
    if (!issue && requested) issue = view ? viewMismatch(view, item) : '固定树索引没有该视图，请检查 id 或补齐包和索引'
    if (!issue && !match.ids.length) issue = '无兼容包，请核对 apiMajor、requiredFeatures 和 accepts'
    const selected = viewId === undefined ? match.selected : match.ids.includes(viewId) ? viewId : null
    if (!issue && !selected) issue = '匹配不唯一，请指定 preferredView'
    return { ...match, selected, requested, schema: item.schema, schemaVersion: item.schemaVersion, anchors: item.anchors, issue }
  })
}
