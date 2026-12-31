import { spawn } from 'node:child_process'
import { once } from 'node:events'
import type { DatabaseSync } from 'node:sqlite'
import { buffer } from 'node:stream/consumers'
import type { Express } from 'express'
import { isSqliteBusy } from './sqlite-lock.ts'
import { historyPath } from './versions.ts'

export function imageType(data: Buffer) {
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (['GIF87a', 'GIF89a'].includes(data.toString('latin1', 0, 6))) return 'image/gif'
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
}

async function* history(cwd: string, args: string[], signal?: AbortSignal): AsyncGenerator<Buffer> {
  const git = spawn('git', ['--git-dir=.', '--work-tree=.', '--no-replace-objects', ...args], {
    cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], signal,
  })
  const done = once(git, 'close').catch(() => [null])
  try {
    yield* git.stdout
    if ((await done)[0] !== 0) throw Error('历史图片无法核实')
  } finally {
    if (git.exitCode === null) git.kill()
    await done
  }
}

function imagePath(file: string) {
  return /\.(png|jpe?g|gif|webp)$/i.test(file) && !/[:\\\0]/.test(file) &&
    !file.split('/').some(part => !part || part === '.' || part === '..')
}

export type ReportImage = { file: string; read(signal?: AbortSignal): AsyncGenerator<Buffer> }

export async function reportImages(db: DatabaseSync, dir: string, runId: string,
  request: { path: string } | { revision: string; signal: AbortSignal }): Promise<ReportImage[]> {
  const row = db.prepare(`SELECT r.revision AS tree, json_extract(v.data,'$.root') AS root,
      json_extract(v.data,'$.base') AS base, json_extract(v.data,'$.files') AS files
    FROM runs r JOIN revisions v ON v.runId=r.id
    WHERE r.id=? AND r.revision=json_extract(v.data,'$.tree') AND json_type(v.data,'$.files')='array'`).get(runId)
  if (!row || typeof row.tree !== 'string' || !/^[a-f0-9]{40}$/.test(row.tree) || typeof row.root !== 'string' ||
      ('revision' in request && request.revision !== row.tree)) throw Error('历史文件清单缺失或不匹配')
  const { root, tree, base } = row
  const paths: unknown[] = JSON.parse(String(row.files))
  if (!paths.length) throw Error('历史文件清单为空')
  const files = new Set<string>()
  for (const file of paths) {
    if (typeof file !== 'string' || !file) throw Error('历史文件清单损坏')
    if ('path' in request && request.path !== file) continue
    if (imagePath(file)) files.add(file)
  }
  if (!files.size && ('path' in request || base === null)) return []
  const cwd = await historyPath(dir, root).catch(() => null)
  if (!cwd) {
    if (!files.size) return []
    throw Error('历史图片库缺失')
  }
  // A diff can disprove completeness or confirm a deletion, never grant access to a path.
  if ('revision' in request && base !== null) {
    if (typeof base !== 'string' || !/^[a-f0-9]{40}$/.test(base)) throw Error('历史起点无效')
    const diff = ['diff-tree', '-r', '--no-renames', '--name-status', '-z', base, tree]
    const changes = (await buffer(history(cwd, diff, request.signal))).toString().split('\0')
    if (changes.pop() !== '' || changes.length % 2) throw Error('历史差异不完整')
    for (let i = 0; i < changes.length; i += 2) {
      const file = changes[i + 1]
      if (changes[i] === 'D') files.delete(file)
      else if (imagePath(file) && !files.has(file)) throw Error('历史文件清单漏列图片')
    }
  }
  return Array.from(files, file => ({ file, read: signal => history(cwd, ['cat-file', 'blob', `${tree}:${file}`], signal) }))
}

export function mountReportImages(app: Express, db: DatabaseSync, dir: string) {
  app.get('/api/runs/:id/image', async (req, res) => {
    const file = req.query.path
    if (typeof file !== 'string') return res.sendStatus(404)
    const [image] = await reportImages(db, dir, req.params.id, { path: file }).catch(error => {
      if (isSqliteBusy(error)) throw error
      return []
    })
    if (!image) return res.sendStatus(404)
    const data = await buffer(image.read()).catch(() => null)
    const mime = data && imageType(data)
    if (!data || !mime) return res.sendStatus(404)
    res.set({ 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' })
      .send(data)
  })
}
