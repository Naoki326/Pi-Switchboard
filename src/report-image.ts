import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { buffer } from 'node:stream/consumers'
import type { Express } from 'express'

export function imageType(data: Buffer) {
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (['GIF87a', 'GIF89a'].includes(data.toString('latin1', 0, 6))) return 'image/gif'
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
}

// Both readers resolve only the recorded tree and its delivery file list.
export function reportImages(db: DatabaseSync, dir: string, runId: string, path?: string) {
  const rows = db.prepare(`SELECT DISTINCT json_extract(v.data,'$.root') AS root, r.revision AS tree, f.value AS file
    FROM runs r JOIN revisions v ON v.runId=r.id, json_each(v.data,'$.files') f
    WHERE r.id=? AND r.revision=json_extract(v.data,'$.tree') AND (? IS NULL OR f.value=?)`)
    .all(runId, path ?? null, path ?? null)
  return rows.flatMap(({ root, tree, file }) => {
    if (typeof file !== 'string' || !/\.(png|jpe?g|gif|webp)$/i.test(file) || /[:\\\0]/.test(file) ||
      file.split('/').some(part => !part || part === '.' || part === '..')) return []
    // cat-file reads only the blob, never a checkout or a symlink target.
    async function* read(signal?: AbortSignal): AsyncGenerator<Buffer> {
      const git = spawn('git', ['--git-dir=.', '--work-tree=.', 'cat-file', 'blob', `${tree}:${file}`], {
        cwd: join(dir, 'development', String(root)), windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], signal,
      })
      const done = once(git, 'close').catch(() => [null])
      try {
        yield* git.stdout
        if ((await done)[0] !== 0) throw Error('历史图片缺失')
      } finally {
        if (git.exitCode === null) git.kill()
        await done
      }
    }
    return [{ file, read }]
  })
}

export function mountReportImages(app: Express, db: DatabaseSync, dir: string) {
  app.get('/api/runs/:id/image', async (req, res) => {
    const file = req.query.path
    if (typeof file !== 'string') return res.sendStatus(404)
    const [image] = reportImages(db, dir, req.params.id, file)
    if (!image) return res.sendStatus(404)
    const data = await buffer(image.read()).catch(() => null)
    const mime = data && imageType(data)
    if (!data || !mime) return res.sendStatus(404)
    res.set({ 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' })
      .send(data)
  })
}
