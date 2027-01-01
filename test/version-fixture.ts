import { execFileSync } from 'node:child_process'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { historicalDeliveries } from './historical-deliveries.ts'
import type { CodeStart } from '../src/model.ts'
import { launch, prepare } from './fixture.ts'

export const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNg+A8AAQIBAEK+vGgAAAAASUVORK5CYII=', 'base64')
export const white = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGP4/x8AAwAB//wl3FEAAAAASUVORK5CYII=', 'base64')

export function privateHistory(dir: string, root: string) {
  const repo = '--git-dir=' + join(dir, 'development', root)
  const read = (...args: string[]) => execFileSync('git', [repo, ...args])
  return {
    history: (...args: string[]) => read(...args).toString().trimEnd(),
    blob: (revision: string, path: string) => read('show', `${revision}:${path}`),
  }
}

// Synthetic deliveries in the same storage format as development.ts. No host sandbox required.
export async function historyFixture(app: Awaited<ReturnType<typeof launch>>, options: {
  firstFailed?: boolean
  beforeLatest?: (projectId: number, selected: CodeStart) => Promise<void>
} = {}) {
  const { projectId, agentId } = await prepare(app)
  const { id: taskId } = await app.request('/tasks', { projectId, agentId, goal: '订单图标与标题', criteria: '旧验收要求' })
  const path = '/tasks/' + taskId
  await app.request(path + '/board', { requestId: 'original', kind: 'note', text: '原讨论' })
  await app.request(path + '/team', { revision: 0, ownerAgentId: agentId, participantIds: [agentId] })
  const root = crypto.randomUUID()
  const origin = join(app.dir, 'development', root)
  const work = join(app.dir, 'sample-source')
  mkdirSync(origin, { recursive: true })
  mkdirSync(join(work, 'src'), { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['--git-dir=' + origin, '--work-tree=' + work, '-c', 'core.autocrlf=false', ...args], { cwd: work, encoding: 'utf8' }).trimEnd()
  git('init', '-q')
  const base = git('write-tree')
  git('update-ref', 'refs/snapshots/base', base)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  function deliver(runId: string, text: string) {
    writeFileSync(join(work, 'src/start.ts'), text + '\n')
    git('add', '--force', '.')
    const tree = git('write-tree')
    git('update-ref', `refs/snapshots/${runId}/${tree}`, tree)
    const files = git('diff', '--name-only', base, tree).split('\n')
    const patch = git('diff', '--binary', base, tree) + '\n'
    const now = new Date().toISOString()
    db.prepare(`INSERT INTO runs(id,taskId,requestId,executor,startedAt,endedAt,status,output,sessionId,agentId,cwd,access,revision)
      VALUES(?,?,?,'北辰',?,?,'succeeded',?,?,?,?,'develop',?)`)
      .run(runId, taskId, runId, now, now, text, crypto.randomUUID(), agentId, realpathSync.native(app.project), tree)
    db.prepare('INSERT INTO revisions VALUES(?,?)').run(runId, JSON.stringify({ root, base, tree, files, patch }))
    db.prepare(`INSERT INTO run_resources SELECT ?,projectId,id,revision,? FROM project_resources WHERE projectId=?`).run(runId, base, projectId)
    return { taskId, runId, tree }
  }
  const first = deliver(root, 'first')
  if (options.firstFailed) db.prepare("UPDATE runs SET status='failed' WHERE id=?").run(first.runId)
  else historicalDeliveries(db, [first.runId])
  writeFileSync(join(work, 'pixel.png'), pixel)
  const selected = deliver(crypto.randomUUID(), 'chosen')
  historicalDeliveries(db, [selected.runId])
  await options.beforeLatest?.(projectId, selected)
  writeFileSync(join(work, 'pixel.png'), white)
  const latest = deliver(crypto.randomUUID(), 'latest')
  historicalDeliveries(db, [latest.runId])
  db.close()
  await app.request(path + '/accept', { runId: latest.runId, revision: latest.tree })
  await app.request(path + '/archive', { archived: true })
  return { agentId, projectId, taskId, origin, first, selected, latest, git }
}
