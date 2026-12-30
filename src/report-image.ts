import { execFile } from 'node:child_process'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import type { Express } from 'express'

const git = promisify(execFile)

export function imageType(data: Buffer) {
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (['GIF87a', 'GIF89a'].includes(data.toString('latin1', 0, 6))) return 'image/gif'
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
}

export function mountReportImages(app: Express, db: DatabaseSync, dir: string) {
  // Resolve the delivery on the server. Neither the project checkout nor a
  // caller-provided Git revision is a source of attachments.
  const delivered = db.prepare(`SELECT json_extract(v.data,'$.root') AS root, r.revision AS tree
    FROM runs r JOIN revisions v ON v.runId=r.id
    WHERE r.id=? AND r.revision=json_extract(v.data,'$.tree')
    AND EXISTS (SELECT 1 FROM json_each(v.data,'$.files') WHERE value=?)`)
  app.get('/api/runs/:id/image', async (req, res) => {
    const file = req.query.path
    if (typeof file !== 'string' || !/\.(png|jpe?g|gif|webp)$/i.test(file) || /[:\\\0]/.test(file) ||
      file.split('/').some(part => !part || part === '.' || part === '..')) return res.sendStatus(404)
    const row = delivered.get(req.params.id, file)
    if (!row) return res.sendStatus(404)
    // cat-file reads only the blob, never a checkout or a symlink target.
    const result = await git('git', ['--git-dir=.', '--work-tree=.', 'cat-file', 'blob', `${row.tree}:${file}`], {
      cwd: join(dir, 'development', String(row.root)), encoding: 'buffer', maxBuffer: Infinity, windowsHide: true,
    }).catch(() => null)
    const mime = result && imageType(result.stdout)
    if (!result || !mime) return res.sendStatus(404)
    res.set({ 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' })
      .send(result.stdout)
  })
}
