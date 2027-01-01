import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { seed } from './artifact-fixture.ts'
import { sha } from './artifact-baseline.ts'

export const base = 'ed96c1b6cf232917ddf0fb00f82de919fde3eace'
export const body = '第一批报价 621 元，含税。\n' + '订单明细，保留原币和采样时间。\n'.repeat(200)

export async function oldLibrary(t: TestContext, build = false) {
  mkdirSync('.scratch', { recursive: true })
  const cwd = mkdtempSync(resolve('.scratch/library-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const input = execFileSync('git', ['archive', base, 'package.json', 'src', 'web', 'test'], {
    timeout: 15000, maxBuffer: 32 * 1024 * 1024,
  })
  execFileSync('tar', ['-xf', '-'], { input, cwd, timeout: 15000 })
  if (build) execFileSync('npm', ['run', 'build'], { cwd, timeout: 30000 })
  const old: typeof import('./fixture.ts') = await import(pathToFileURL(join(cwd, 'test/fixture.ts')).href)
  const dir = join(cwd, 'board')
  const app = await old.launch(dir)
  try {
    await seed(app)
    await app.request('/projects', { path: app.project })
    const db = new DatabaseSync(join(dir, 'board.sqlite'))
    try {
      const draft = { formatVersion: 1, title: '报价报告', assets: [], sections: [
        { id: 'terms', title: '报价条款', blocks: [{ id: 'amount', kind: 'text', text: body }] },
      ] }
      const manifest = JSON.stringify(draft)
      db.exec("UPDATE runs SET executor='陆明' WHERE id='team'")
      db.prepare(`INSERT INTO artifacts SELECT id,taskId,cycle,executor,1,revision,?,? FROM runs WHERE id IN ('report','team')`)
        .run(manifest, sha(manifest))
      db.exec("INSERT INTO artifact_deliveries VALUES ('report'),('team')")
      return { old, dir, project: app.project, digest: sha(manifest) }
    } finally { db.close() }
  } finally { await app.close() }
}
