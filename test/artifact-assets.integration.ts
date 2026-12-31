import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import express from 'express'
import { once } from 'node:events'
import { mountReportImages } from '../src/report-image.ts'
import { chromium } from 'playwright-core'
import { collectAssets, readAsset } from '../src/artifacts/assets.ts'
import type { Asset } from '../src/artifacts/contract.ts'
import { openWorkspace } from '../src/development.ts'
import { sha } from './artifact-baseline.ts'
import { hallFiles } from './artifact-hall.ts'

export async function hallWorkspace() {
  const files = hallFiles()
  await mkdir('.scratch', { recursive: true })
  const root = await mkdtemp(resolve('.scratch/hall-'))
  const project = join(root, 'project'), dir = join(root, 'data')
  await mkdir(dir)
  execFileSync('git', ['init', '--template=', '-q', project], { timeout: 5000 })
  const assets: Asset[] = [], paths: Record<string, string> = {}
  for (const [name, data] of files) {
    await mkdir(dirname(join(project, name)), { recursive: true })
    await writeFile(join(project, name), data)
    const id = 'file-' + assets.length
    paths[id] = name
    assets.push({ id, digest: sha(data), caption: id, byteLength: data.length, relation: 'work',
      mediaType: name.endsWith('.png') ? 'image/png' : 'text/plain' })
  }
  const workspace = await openWorkspace(dir, crypto.randomUUID(), project)
  return { root, project, dir, files, assets, paths, workspace, async close() {
    await workspace.close()
    await rm(root, { recursive: true, force: true })
  } }
}

export async function inventory(dir: string, taskId: number) {
  const folder = join(dir, 'artifacts', String(taskId))
  return Promise.all((await readdir(folder)).sort().map(async digest => {
    const { ino, size } = await stat(join(folder, digest))
    return { digest, ino, size }
  }))
}

if (import.meta.main) test('大厅十图和三份文件脱离副本及历史后逐字节读回，图片全部解码', async t => {
  const hall = await hallWorkspace()
  t.after(hall.close)
  const { dir, workspace, assets, paths, files, project, root } = hall
  await collectAssets(dir, 1, workspace, assets, paths)
  const first = await inventory(dir, 1)
  assert.equal(first.length, 13)
  await collectAssets(dir, 1, workspace, assets, paths)
  assert.deepEqual(await inventory(dir, 1), first)
  const [selected, other] = assets.filter(a => a.mediaType === 'image/png')
  const snapshot = await workspace.snapshot()
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE runs(id TEXT, revision TEXT); CREATE TABLE revisions(runId TEXT, data TEXT)')
  db.prepare('INSERT INTO runs VALUES (?, ?)').run('old', snapshot.tree)
  db.prepare('INSERT INTO revisions VALUES (?, ?)').run('old', JSON.stringify({ ...snapshot, files: [paths[selected.id]] }))
  const app = express()
  mountReportImages(app, db, dir)
  const server = app.listen(0, '127.0.0.1')
  t.after(() => { server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const image = (a: Asset) => fetch(`http://127.0.0.1:${address.port}/api/runs/old/image?path=${encodeURIComponent(paths[a.id])}`)
  assert.deepEqual(Buffer.from(await (await image(selected)).arrayBuffer()), files.get(paths[selected.id]))
  assert.equal((await image(other)).status, 404)
  await workspace.write(join(project, paths[selected.id]), files.get(paths[other.id])!)
  const sameName = { ...other, id: selected.id }
  await collectAssets(dir, 2, workspace, [sameName], { [selected.id]: paths[selected.id] })
  assert.deepEqual(await readAsset(dir, 2, sameName), files.get(paths[other.id]))
  await workspace.close()
  await rename(project, join(root, 'moved'))
  await rename(join(dir, 'development'), join(root, 'history'))
  const browser = await chromium.launch({ channel: 'chrome', executablePath: process.env.CHROME, timeout: 10000 })
  t.after(() => browser.close())
  const page = await browser.newPage()
  let count = 0
  for (const a of assets) {
    if (a.digest !== sameName.digest) await assert.rejects(readAsset(dir, 2, a))
    const data = await readAsset(dir, 1, a)
    assert.deepEqual(data, files.get(paths[a.id]))
    if (a.mediaType !== 'image/png') continue
    const size = await page.evaluate(async encoded => {
      const img = new Image()
      img.src = 'data:image/png;base64,' + encoded
      await img.decode()
      return [img.naturalWidth, img.naturalHeight]
    }, data.toString('base64'))
    assert.deepEqual(size, paths[a.id].includes('desktop') ? [1360, 860] : [390, 844])
    count++
  }
  assert.equal(count, 10)
})
