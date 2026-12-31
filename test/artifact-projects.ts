import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext } from 'node:test'
import { parseViewIndex, parseViewManifest } from '../src/artifacts/view-package.ts'
import { parseArtifact } from '../src/artifacts/contract.ts'
import { snapshot } from '../src/artifacts/store.ts'
import { launch, waitRun } from './fixture.ts'
import { sha } from './artifact-baseline.ts'

function file(base: string, name: string) {
  const root = realpathSync(base)
  const path = resolve(root, name)
  assert.ok(path.startsWith(root + sep) && path === realpathSync(path))
  return path
}

export async function rehearsal(t: TestContext) {
  let input: object | undefined
  const app = await launch(undefined, { rehearsal: () => input, contextWindow: 500000 })
  t.after(app.close)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const agent = await app.request('/agents', { name: '核对员', role: '核对资料', provider: 'lab', model: 'scout' })
  async function project(source: string, path: string) {
    assert.ok(path === app.project || path === app.second)
    const project = await app.request('/projects', { path })
    const folder = join(path, 'artifact-views')
    const assets = join(path, 'materials')
    mkdirSync(assets)
    const work = () => app.request('/tasks', { projectId: project.id, goal: '独立阅读演练' })
    const task = await work()
    let installed = false
    function install(base?: string) {
      if (installed) renameSync(folder, join(app.dir, crypto.randomUUID()))
      installed = !!base
      if (!base) return
      const index = readFileSync(file(base, 'artifact-views/index.json'))
      for (const pin of parseViewIndex(index)) {
        const name = 'artifact-views/' + pin.id + '/'
        const manifest = readFileSync(file(base, name + 'manifest.json'))
        const view = parseViewManifest(pin, manifest)
        mkdirSync(join(folder, pin.id), { recursive: true })
        copyFileSync(file(base, name + view.entry), join(folder, pin.id, view.entry))
        writeFileSync(join(folder, pin.id, 'manifest.json'), manifest)
      }
      writeFileSync(join(folder, 'index.json'), index)
    }
    async function run(taskId: number, payload?: object) {
      input = payload
      try {
        const { id } = await app.request('/tasks/' + taskId + '/runs', { agentId: agent.id, requestId: crypto.randomUUID() })
        await waitRun(app, id, r => r.status === 'succeeded', 60000)
        return String(id)
      } finally { input = undefined }
    }
    async function publish(base?: string) {
      install(base)
      await run((await work()).id)
    }
    async function deliver(name: string) {
      const raw = JSON.parse(readFileSync(file(source, name), 'utf8'))
      const draft = parseArtifact(raw.draft ?? raw)
      const paths: Record<string,string> = Object.create(null)
      for (const asset of draft.assets) {
        const data = readFileSync(file(source, raw.paths[asset.id]))
        assert.equal(sha(data), asset.digest)
        assert.equal(data.length, asset.byteLength)
        paths[asset.id] = 'materials/' + asset.digest
        writeFileSync(join(assets, asset.digest), data)
      }
      const id = await run(task.id, { draft, paths })
      const saved = snapshot(db, id)
      if (!saved) throw Error('未封存：' + String(db.prepare("SELECT result FROM activity WHERE runId=? AND tool='prepare_artifact'").get(id)?.result).slice(0, 180))
      assert.equal(saved.digest, sha(JSON.stringify(draft)))
      const api = '/runs/' + id + '/artifact'
      const views = async () => {
        assert.equal((await app.request(api)).digest, saved.digest)
        return (await app.request(api + '/views')).views as {id:string; name:string; version:string; digest:string}[]
      }
      return { id, task: task.id as number, draft, digest: saved.digest, url: app.url + '/#desk/' + task.id + '/' + id,
        api: app.url + '/api' + api, views }
    }
    return { install, publish, deliver, withdraw: () => renameSync(assets, join(app.dir, crypto.randomUUID())) }
  }
  return { app, project, db }
}
type Project = Awaited<ReturnType<Awaited<ReturnType<typeof rehearsal>>['project']>>
export type Delivery = Awaited<ReturnType<Project['deliver']>>
