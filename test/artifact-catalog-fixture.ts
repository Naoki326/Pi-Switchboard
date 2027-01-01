import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { moduleDigest } from '../src/artifacts/view-package.ts'
import { contentDigest } from '../src/artifacts/store.ts'
import { seed } from './artifact-fixture.ts'
import { historicalDeliveries } from './historical-deliveries.ts'
import type { launch } from './fixture.ts'

export function sample(id: string, version = '1.0.0', suffix = '') {
  const module = Buffer.from(`throw Error('never execute'); export function mount(){} export const update = () => null; export function dispose(){} // ${id}${version}${suffix}`)
  const pin = { id, version, digest: moduleDigest(module) }
  const manifest = { ...pin, name: id, apiMajor: 1, entry: 'main.js', requiredFeatures: [], accepts: [{ schema: 'sample', min: 1, max: 2 }] }
  return { pin, manifest, module }
}

export function packages(path: string, samples: ReturnType<typeof sample>[]) {
  const folder = join(path, 'artifact-views')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'index.json'), JSON.stringify({ views: samples.map(s => s.pin) }))
  for (const { pin, manifest, module } of samples) {
    const dir = join(folder, pin.id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
    writeFileSync(join(dir, 'main.js'), module)
  }
}

export async function catalogFixture(app: Awaited<ReturnType<typeof launch>>) {
  await seed(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  await app.request('/projects', { name: '项目', path: app.project })
  db.exec('UPDATE tasks SET projectId=1 WHERE id=1')
  const manifest = JSON.stringify({ formatVersion: 1, title: '稿件', assets: [], sections: [
    { id: 's', title: '正文', blocks: [{ id: 'b', kind: 'text', text: '内容' }] },
  ], projections: [{ schema: 'sample', schemaVersion: 1, anchors: [{ sectionId: 's' }], dataRef: { sectionId: 's', blockId: 'b' }, preferredView: 'first' }] })
  const digest = contentDigest(manifest)
  function start(samples?: ReturnType<typeof sample>[], preview = false) {
    const id = crypto.randomUUID()
    const cwd = join(app.dir, 'development', id)
    mkdirSync(cwd, { recursive: true })
    const git = (...args: string[]) => execFileSync('git', ['--git-dir=.', '--work-tree=.', ...args], { cwd, encoding: 'utf8', timeout: 5000 }).trim()
    execFileSync('git', ['init', '--bare', '-q'], { cwd, timeout: 5000 })
    const empty = git('write-tree')
    if (samples) {
      packages(cwd, samples)
      git('add', '--force', 'artifact-views')
    }
    const tree = git('write-tree')
    const base = preview ? empty : tree
    git('update-ref', 'refs/snapshots/base', base)
    git('update-ref', `refs/snapshots/${id}/${tree}`, tree)
    db.prepare(`INSERT INTO runs(id,requestId,taskId,executor,agentId,startedAt,endedAt,status,output,cwd,access,revision)
      SELECT ?,?,1,executor,agentId,startedAt,endedAt,status,'说明',?,'develop',? FROM runs WHERE id='report'`)
      .run(id, id, app.project, preview ? tree : null)
    db.prepare('INSERT INTO revisions VALUES(?,?)').run(id, JSON.stringify({ root: id, base, tree, files: preview ? ['artifact-views/index.json'] : [], patch: '' }))
    db.prepare('INSERT INTO run_resources VALUES(?,1,1,1,?)').run(id, base)
    db.prepare('INSERT INTO artifacts SELECT id,taskId,cycle,executor,1,revision,?,? FROM runs WHERE id=?').run(manifest, digest, id)
    historicalDeliveries(db, [id])
    return { id, base, tree, cwd }
  }
  return { db, start, digest }
}
