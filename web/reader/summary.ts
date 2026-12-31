import type { Block, Section, Target } from '../../src/artifacts/contract.ts'
import { passage, summaryExcerpt } from '../artifact.ts'
import type { Reading } from './useArtifact.ts'

export type SummaryItem = {
  title: string
  source: '作者概括' | '本地节选' | '结构索引' | '资料缺口'
  text: string
  target: Target
}

function sameVersion(value: object, runId: string) {
  return !('runId' in value) || value.runId === runId
}

function matches(reading: Reading, section: Section, target: Target) {
  if (!sameVersion(target, reading.runId) || target.sectionId !== section.id) return false
  const { blockId, range } = target
  if (blockId === undefined) return range === undefined
  const block = section.blocks.find(b => b.id === blockId)
  if (!block) return false
  if ('assetId' in block) return reading.assets.some(a => a.id === block.assetId) &&
    (range === undefined || (range?.kind === 'asset' && range.assetId === block.assetId))
  if (range === undefined) return true
  return range?.kind === (block.kind === 'code' ? 'code' : 'text') && Number.isInteger(range.startLine) &&
    Number.isInteger(range.endLine) && range.startLine >= 1 && range.endLine >= range.startLine &&
    range.endLine <= block.text.split(/\r\n?|\n/).length
}

function local(reading: Reading, section: Section, block: Block): SummaryItem {
  const target = { sectionId: section.id, blockId: block.id }
  const title = section.title
  if ('assetId' in block) {
    const asset = reading.assets.find(a => a.id === block.assetId)
    if (!asset) return { title, target, source: '资料缺口', text: `缺少资源 · ${block.name}` }
    return { title, target: { ...target, range: { kind: 'asset' as const, assetId: asset.id } },
      source: '结构索引', text: `${block.name} · ${asset.caption}` }
  }
  if (block.kind === 'code' || block.kind === 'diagram') {
    return { title, target, source: '结构索引', text: block.kind === 'code' ? block.language || '代码' : '图示' }
  }
  const json = reading.kind === 'legacy' && block.kind === 'text' && !!section.parentId
  const excerpt = json ? { text: block.text, line: 1 } : summaryExcerpt(block.text)
  if (!excerpt || (json && /^(对象|数组)$/.test(block.text))) {
    return { title, target, source: '结构索引', text: block.kind === 'table' ? '表格' : '查看本节' }
  }
  const { line, text } = excerpt
  return { title, source: '本地节选', text: passage(text, 220),
    target: { ...target, range: { kind: 'text' as const, startLine: line, endLine: line } } }
}

export function summaryLength(reading: Reading) {
  const { sections } = reading
  if (reading.kind !== 'legacy' || sections.length < 2 || sections.at(-1)?.title !== '原件' || sections.at(-1)?.line !== 1) return sections.length
  return sections[0].title === '组队提案' ? 1 : sections.length - 1
}

export async function summaryItems(reading: Reading, offset = 0, count = 8): Promise<SummaryItem[]> {
  const hints = await reading.readHints().catch(() => undefined)
  const authored = hints && sameVersion(hints, reading.runId) && Array.isArray(hints.summary) ? hints.summary : []
  const page = reading.sections.slice(offset, Math.min(offset + count, summaryLength(reading)))
  const groups = await Promise.all(page.map(async ({ id, title }): Promise<SummaryItem[]> => {
    const section = await reading.readSection(id).catch(() => undefined)
    if (!section || section.id !== id || !section.blocks.length) {
      return [{ title, target: { sectionId: id }, source: '资料缺口', text: '区块未能读取，请回正文重试。' }]
    }
    const items: SummaryItem[] = []
    const covered = new Set<string>()
    for (const item of authored) {
      if (!item?.target || typeof item.target !== 'object' || typeof item.text !== 'string' || !item.text.trim() || !sameVersion(item, reading.runId) ||
          !matches(reading, section, item.target)) continue
      items.push({ title, target: item.target, source: '作者概括', text: item.text })
      if (item.target.blockId) covered.add(item.target.blockId)
    }
    if (items.some(item => !item.target.blockId)) return items
    for (const block of section.blocks) if (!covered.has(block.id)) items.push(local(reading, section, block))
    return items
  }))
  return groups.flat()
}
