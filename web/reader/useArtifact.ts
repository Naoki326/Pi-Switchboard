import { useEffect, useMemo, useState } from 'react'
import type { ArtifactDraft, Asset, Section } from '../../src/artifacts/contract.ts'
import { legacyArtifact } from '../../src/artifacts/legacy.ts'
import { embeddedMap, type Topic } from '../mindmap.ts'

import type { Catalog } from '../views/ProjectTabs.tsx'

type Entry = Omit<Section, 'blocks' | 'order'> & { line?: number; path?: string }
type Hints = Pick<ArtifactDraft, 'map' | 'summary' | 'projections' | 'basis'>
type Version = { runId: string; digest: string }
type BoundHints = Version & Omit<Hints, 'summary'> & { summary?: (NonNullable<Hints['summary']>[number] & Version)[] }
type IndexPage = {
  runId: string; taskId: number; kind: 'snapshot' | 'legacy'; digest: string; title: string
  sections: Entry[]; assets: Asset[]; nextOffset?: number; catalog?: Catalog | 'deferred'
}
export type Reading = {
  runId: string; title: string; kind: 'snapshot' | 'legacy'; sections: Entry[]; assets: Asset[]
  catalogUrl?: string
  viewsUrl?: (id?: string) => string
  catalog?: Catalog | 'deferred'
  digest?: string
  fields?: boolean
  standaloneMap?: () => Topic | undefined
  recovered?: ReadonlyMap<string, Section>
  readSection: (id: string) => Promise<Section>
  readHints: () => Promise<Hints>
  assetUrl: (id: string) => string
  exportUrl: string
}

async function get<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal })
  if (!response.ok) throw Error([404, 409, 412].includes(response.status) ? '所读作品已失效或损坏。' : '作品读取失败。')
  return response.json()
}

type SectionStatus = 'pending' | 'ready' | { id: string; retrying: boolean }

async function snapshot(runId: string, taskId: number, signal: AbortSignal, report: (status: SectionStatus) => void): Promise<Reading> {
  const base = `./api/runs/${encodeURIComponent(runId)}/artifact`
  let query = `?taskId=${taskId}`
  async function directory(offset: number): Promise<IndexPage> {
    const page = await get<IndexPage | { entryOffset: number; digest: string; runId: string; taskId: number }>(
      base + query + (offset ? '&offset=' + offset : ''), signal)
    if (!('entryOffset' in page)) return page
    if (page.entryOffset !== offset || page.taskId !== taskId || page.runId !== runId || !page.digest)
      throw Error('目录条目与所读作品不匹配。')
    return get<IndexPage>(base + '/entries/' + offset + '?taskId=' + taskId + '&digest=' + encodeURIComponent(page.digest), signal)
  }
  const index = await directory(0)
  if (index.runId !== runId || index.taskId !== taskId || index.kind !== 'snapshot' || !index.digest) throw Error('所读交付与作品不匹配。')
  query += `&digest=${encodeURIComponent(index.digest)}`
  let cursor = index.nextOffset
  while (cursor !== undefined) {
    if (cursor !== index.sections.length + index.assets.length || cursor <= 0) throw Error('作品目录分页无效。')
    const page = await directory(cursor)
    if (page.digest !== index.digest || page.runId !== runId || page.taskId !== taskId || page.kind !== index.kind ||
        (!page.sections.length && !page.assets.length)) throw Error('作品目录已失效。')
    index.sections.push(...page.sections)
    index.assets.push(...page.assets)
    cursor = page.nextOffset
  }
  const cache = new Map<string, Promise<Section>>()
  const failed = new Set<string>()
  const recovered = new Map<string, Section>()
  let pending = 0
  function reportStatus() {
    if (signal.aborted) return
    const id = failed.values().next().value
    report(id !== undefined ? { id, retrying: cache.has(id) } : pending ? 'pending' : 'ready')
  }
  return {
    ...index, recovered, kind: 'snapshot', exportUrl: base + '/export' + query,
    viewsUrl: id => base + '/views' + (id ? '/' + encodeURIComponent(id) : '') + query,
    assetUrl: id => `${base}/assets/${encodeURIComponent(id)}${query}`,
    async readHints() {
      const hints = await get<BoundHints>(base + '/hints' + query, signal)
      const sameVersion = (value: Version) => value?.runId === runId && value.digest === index.digest
      if (!sameVersion(hints)) throw Error('阅读线索与所读版本不匹配。')
      return { ...hints, summary: hints.summary?.filter(sameVersion) }
    },
    readSection(id) {
      const cached = cache.get(id)
      if (cached) return cached
      const request = get<Section>(`${base}/sections/${encodeURIComponent(id)}${query}`, signal).then(section => {
        if (section.id !== id || !Array.isArray(section.blocks) || !section.blocks.length) throw Error('区块已失效。')
        if (failed.delete(id)) recovered.set(id, section)
        return section
      }).catch(error => {
        cache.delete(id)
        failed.add(id)
        throw error
      }).finally(() => {
        pending--
        reportStatus()
      })
      cache.set(id, request)
      pending++
      reportStatus()
      return request
    },
  }
}

function legacy(runId: string, taskId: number, text: string, delivery: boolean, digest?: string): Reading | undefined {
  const draft = legacyArtifact(runId, text, '原报告')
  if (!draft) return
  const original = draft.sections.at(-1)?.blocks[0].kind === 'code' && draft.sections.length > 1
  const sections = original ? draft.sections.slice(0, -1) : draft.sections
  const blocks = new Map(sections.map(section => [section.id, section]))
  const paths = new Map<string, string>()
  const [first] = sections
  const base = './api/runs/' + encodeURIComponent(runId) + '/artifact'
  const query = '?taskId=' + taskId + '&digest=' + encodeURIComponent(digest ?? '')
  let tree: Topic | undefined
  return {
    runId, kind: 'legacy', title: draft.title, assets: [], assetUrl: () => '',
    exportUrl: delivery ? `./api/runs/${encodeURIComponent(runId)}/artifact/export?taskId=${taskId}` : '',
    ...(delivery && digest ? {
      digest, catalogUrl: base + '/catalog' + query,
      viewsUrl: (id?: string) => base + '/views' + (id ? '/' + encodeURIComponent(id) : '') + query,
    } : {}),
    fields: original,
    standaloneMap: sections.length === 1 && first.blocks[0].kind === 'diagram' ? () => {
      if (tree) return tree
      const topic = embeddedMap(text, first.title)
      if (topic) tree = { ...topic, target: { sectionId: first.id, blockId: first.blocks[0].id } }
      return tree
    } : undefined,
    sections: sections.map(({ id, title, parentId }) => {
      const path = parentId && original ? paths.get(parentId) : undefined
      if (original) paths.set(id, path ? `${path} / ${title}` : title)
      return { id, title, parentId, path, line: Number(/-L(\d+)-\d+$/.exec(id)?.[1]) }
    }),
    readHints: async () => ({ map: draft.map }),
    async readSection(id) {
      const section = blocks.get(id)
      if (!section) throw Error('原报告没有这个区块。')
      return section
    },
  }
}

export function useArtifact(runId: string, taskId: number, text: string, sealed = false, delivery = true, digest?: string) {
  const [attempt, retry] = useState(0)
  const local = useMemo(() => sealed ? undefined : legacy(runId, taskId, text, delivery, digest), [sealed, runId, taskId, text, delivery, digest])
  const key = `${taskId}:${runId}:${attempt}`
  const [result, set] = useState<{ key: string; reading?: Reading; error?: string; status?: SectionStatus }>()
  useEffect(() => {
    if (!sealed) return
    const controller = new AbortController()
    snapshot(runId, taskId, controller.signal, status => {
      set(value => {
        if (value?.key !== key || value.status === status) return value
        return { ...value, status }
      })
    }).then(reading => {
      if (!controller.signal.aborted) set({ key, reading })
    }, error => {
      if (!controller.signal.aborted) set({ key, error: error.message })
    })
    return () => controller.abort()
  }, [key, sealed, runId, taskId])
  const current = sealed && result?.key === key ? result : undefined
  const source = local ?? current?.reading
  const failure = typeof current?.status === 'object' ? current.status : undefined
  function retrySection() {
    if (!source || !failure || failure.retrying) return
    void source.readSection(failure.id).catch(() => {})
  }
  return { reading: source, error: current?.error, reload: () => retry(n => n + 1), failure, retrySection,
    readable: sealed ? current?.status === 'ready' : !!local }
}
