import { createHash } from 'node:crypto'
import type { Request, Response } from 'express'
import { deskDeltaEncoding, deskMetadata, type DeskDelta } from './desk-delta.ts'
import type { Desk } from './model.ts'

const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url')
type Rows = ReadonlyArray<readonly [id: number, stamp: string]>
function rows(items: readonly { id: number }[]): Rows {
  return items.map(item => [item.id, fingerprint(item)])
}
function difference<T extends { id: number }>(before: Rows, after: Rows, items: T[]) {
  if (before.length === after.length && after.every(([id, stamp], i) => before[i][0] === id && before[i][1] === stamp)) return
  const old = new Map(before)
  return {
    order: after.map(([id]) => id),
    upsert: items.filter((item, i) => old.get(item.id) !== after[i][1]),
  }
}
type Manifest = { work: number; metadata: string; tasks: Rows; agents: Rows; projects: Rows; crews: Rows }

export function deskSync() {
  // Keep recent identifiers and stamps, never historical work content. On a
  // restart or eviction the same request can fall back to a current snapshot.
  const recent = new Map<string, Manifest>()
  return (req: Request, res: Response, work: number | undefined, desk: Desk) => {
    if (work === undefined) return res.json(desk)
    res.vary('A-IM')
    if (req.get('A-IM') !== deskDeltaEncoding) return res.json(desk)

    const metadata = deskMetadata(desk)
    const crews = desk.crews ?? []
    const next: Manifest = {
      work, metadata: fingerprint(metadata), tasks: rows(desk.tasks), agents: rows(desk.agents),
      projects: rows(desk.projects), crews: rows(crews),
    }
    const tag = '"desk-' + fingerprint(next) + '"'
    const base = req.get('If-None-Match')
    const previous = base === undefined ? undefined : recent.get(base)
    recent.delete(tag)
    recent.set(tag, next)
    if (recent.size > 64) recent.delete(recent.keys().next().value!)
    res.set('ETag', tag)
    if (req.fresh) return res.status(304).end()
    if (req.method !== 'GET' || !base || previous?.work !== work || base === tag) return res.json(desk)

    const delta: DeskDelta = {
      metadata: previous.metadata === next.metadata ? undefined : metadata,
      tasks: difference(previous.tasks, next.tasks, desk.tasks),
      agents: difference(previous.agents, next.agents, desk.agents),
      projects: difference(previous.projects, next.projects, desk.projects),
      crews: difference(previous.crews, next.crews, crews),
    }
    return res.status(226).set({ 'IM': deskDeltaEncoding, 'Delta-Base': base }).json(delta)
  }
}
