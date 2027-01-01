import type { DatabaseSync } from 'node:sqlite'
import { pipeline } from 'node:stream/promises'
import type { Express, Request, Response } from 'express'
import { imageType, reportImages } from '../report-image.ts'
import { isSqliteBusy } from '../sqlite-lock.ts'
import { exportArtifact } from './export.ts'
import { readAsset } from './assets.ts'
import type { Asset, Section } from './contract.ts'
import { legacyInput } from './legacy-view.ts'
import { deliveryViews, viewModule } from './catalog.ts'
import { artifactFor, OriginalUnavailable, type Artifact } from './source.ts'
import { installVersions, listVersions, openVersion, saveDocument } from './versions.ts'

export { artifactFor } from './source.ts'

function indexPage({ runId, taskId, digest, kind, draft }: Artifact, offset: number, single = false) {
  const { title, sections, assets } = draft
  const total = sections.length + assets.length
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= total) return
  const page = { runId, taskId, digest, kind, title,
    sections: [] as Omit<Section, 'blocks' | 'order'>[], assets: [] as Asset[] }
  // Reserve the longest possible cursor and count encoded JSON bytes, not UTF-16 units.
  let left = 128 * 1024 - Buffer.byteLength(JSON.stringify({ ...page, nextOffset: total }))
  for (let i = offset; i < total; i++) {
    const section = sections[i]
    const item = section ? { id: section.id, title: section.title, parentId: section.parentId, source: section.source }
      : assets[i - sections.length]
    left -= Buffer.byteLength(JSON.stringify(item)) + 1
    if (!single && left < 0) {
      if (i > offset) return { ...page, nextOffset: i }
      return { runId, taskId, digest, kind, entryOffset: offset, nextOffset: i + 1 < total ? i + 1 : undefined }
    }
    if ('mediaType' in item) page.assets.push(item)
    else page.sections.push(item)
    if (single) return { ...page, nextOffset: i + 1 < total ? i + 1 : undefined }
  }
  return page
}

export function mountArtifacts(app: Express, db: DatabaseSync, dir: string) {
  installVersions(db)
  app.get('/api/artifacts', (_req, res) => res.json(listVersions(db)))
  app.post('/api/artifacts', async (req, res) => res.json(await saveDocument(db, dir, req.body)))
  app.get('/api/artifacts/:artifactId/versions/:versionId', async (req, res) => {
    res.json(await openVersion(db, dir, req.params))
  })

  function get(path: string, send: (art: Artifact, req: Request, res: Response) => unknown) {
    app.get<{ id: string }>('/api/runs/:id/artifact' + path, async (req, res) => {
      let art: Artifact | undefined
      try { art = artifactFor(db, req.params.id) } catch (error) {
        if (isSqliteBusy(error)) throw error
        const message = error instanceof OriginalUnavailable ? error.message : '作品清单缺失、损坏或与交付不匹配，无法读取作品'
        return res.status(409).json({ error: message })
      }
      if (!art || (req.query.taskId !== undefined && req.query.taskId !== String(art.taskId))) return res.sendStatus(404)
      if (req.query.digest !== undefined && req.query.digest !== art.digest) return res.sendStatus(412)
      await send(art, req, res)
    })
  }
  async function directory(art: Artifact, suggest = false) {
    const { views, matches, issues, alternatives } = await deliveryViews(db, dir, art)
    let suggestion: string | undefined
    if (suggest && !views.length && alternatives.length) {
      const recent = db.prepare(`SELECT d.id FROM deliveries d JOIN run_sources p ON p.runId=d.id
        WHERE p.id=? AND d.taskId=? AND d.id<>? AND d.agentId IS NOT NULL AND length(d.output)<=524288
        ORDER BY d.startedAt DESC LIMIT 24`).all(art.projectId, art.taskId, art.runId)
      for (const { id } of recent) {
        let other
        try { other = artifactFor(db, String(id)) } catch { continue }
        if (other?.kind !== 'legacy') continue
        const { draft } = other
        if (alternatives.some(v => v.legacyJson && legacyInput(draft, v.legacyJson))) {
          suggestion = other.runId
          break
        }
      }
    }
    return { runId: art.runId, digest: art.digest, matches, issues, suggestion,
      views: views.map(({ id, name, digest, version }) => ({ id, name, digest, version })) }
  }
  get('/catalog', async (art, _req, res) => {
    res.set('Cache-Control', 'no-store').json(await directory(art, true))
  })
  async function firstPage(art: Artifact, page: object) {
    if (!art.projectId) return page
    try {
      const catalog = await directory(art)
      if (!catalog.views.length && !catalog.issues.length) return page
      if (Buffer.byteLength(JSON.stringify({ ...page, catalog })) <= 128 * 1024) return { ...page, catalog }
      return { ...page, catalog: 'deferred' }
    } catch { return page }
  }
  get('', async (art, req, res) => {
    const offset = req.query.offset ?? '0'
    if (typeof offset !== 'string' || !/^\d+$/.test(offset)) return res.sendStatus(400)
    const page = indexPage(art, Number(offset))
    if (page === undefined) return res.sendStatus(400)
    if (offset !== '0' || 'entryOffset' in page) return res.json(page)
    const first = await firstPage(art, page)
    if (first !== page && Buffer.byteLength(JSON.stringify(first)) > 128 * 1024)
      return res.json({ runId: art.runId, taskId: art.taskId, digest: art.digest, entryOffset: 0 })
    res.json(first)
  })
  get('/entries/:offset', async (art, req, res) => {
    const offset = req.params.offset
    if (typeof offset !== 'string' || !/^\d+$/.test(offset)) return res.sendStatus(400)
    const item = indexPage(art, Number(offset), true)
    if (!item) return res.sendStatus(404)
    res.json(offset === '0' ? await firstPage(art, item) : item)
  })
  get('/views', async (art, _req, res) => {
    const { views, matches, issues } = await deliveryViews(db, dir, art)
    res.set('Cache-Control', 'no-store').json({ runId: art.runId, digest: art.digest, matches, issues,
      views: views.map(entry => {
        if (entry.source === 'local') return entry
        const { root, ...view } = entry
        return view
      }) })
  })
  get('/views/:viewId', async (art, req, res) => {
    const find = async (requested?: string) => (await deliveryViews(db, dir, art, requested)).views.find(v => v.id === req.params.viewId)
    const view = await find(String(req.params.viewId))
    if (!view) return res.sendStatus(404)
    if (req.query.viewDigest !== undefined && req.query.viewDigest !== view.digest) return res.sendStatus(412)
    const module = await viewModule(dir, view).catch(() => null)
    if (!module) return res.sendStatus(409)
    if ((await find())?.manifestDigest !== view.manifestDigest) return res.sendStatus(412)
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" })
      .json({ id: view.id, version: view.version, digest: view.digest, module,
        legacy: art.kind === 'legacy' && view.legacyJson ? legacyInput(art.draft, view.legacyJson) : undefined })
  })
  get('/export', async (art, _req, res) => {
    const original = art.kind === 'legacy'
      ? String(db.prepare('SELECT output FROM deliveries WHERE id=? AND taskId=?').get(art.runId, art.taskId)!.output)
      : ''
    const refs = new Map(db.prepare('SELECT assetId,digest FROM artifact_assets WHERE runId=?')
      .all(art.runId).map(row => [row.assetId, row.digest]))
    if (art.draft.assets.some(asset => refs.get(asset.id) !== asset.digest))
      return res.status(409).json({ error: '作品的资源清单不完整，无法导出' })
    const controller = new AbortController()
    const cancel = () => controller.abort()
    res.once('close', cancel)
    try {
      const images = art.kind === 'legacy' && art.revision !== null
        ? await reportImages(db, dir, art.runId, { revision: art.revision, signal: controller.signal }) : []
      const html = await exportArtifact(dir, art, original, images, controller.signal)
      res.set({ 'Content-Type': 'application/octet-stream', 'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': 'attachment; filename="artifact-' + art.digest.slice(0, 12) + '.html"' })
      await pipeline(html, res, { signal: controller.signal })
    } catch (error) {
      if (isSqliteBusy(error)) throw error
      if (res.destroyed) return
      if (res.headersSent) return res.destroy()
      res.status(409).json({ error: '资源无法核实，未生成不完整的导出件' })
    } finally { res.off('close', cancel) }
  })
  get('/sections/:sectionId', ({ draft }, req, res) => {
    const section = draft.sections.find(s => s.id === req.params.sectionId)
    if (!section) return res.sendStatus(404)
    res.json(section)
  })
  get('/hints', ({ runId, digest, draft: { map, summary, projections, basis } }, _req, res) => {
    res.json({ runId, digest, map, summary: summary?.map(item => ({ ...item, runId, digest })), projections, basis })
  })
  get('/assets/:assetId', async ({ runId, taskId, draft }, req, res) => {
    const asset = draft.assets.find(a => a.id === req.params.assetId)
    if (!asset) return res.sendStatus(404)
    const ref = db.prepare('SELECT digest FROM artifact_assets WHERE runId=? AND assetId=?').get(runId, asset.id)
    const data = ref?.digest === asset.digest ? await readAsset(dir, taskId, asset).catch(() => null) : null
    const png = asset.mediaType === 'image/png'
    if (!data || (png && imageType(data) !== 'image/png')) return res.status(409).json({ error: '资源缺失或损坏' })
    res.set({ 'Content-Type': png ? 'image/png' : 'application/octet-stream',
      'Content-Disposition': png ? 'inline' : 'attachment', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox", 'Cross-Origin-Resource-Policy': 'same-origin' }).send(data)
  })
}
