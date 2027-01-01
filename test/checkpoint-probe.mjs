import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'

// Hold the real Workspace snapshot at the investigator boundary, without starting a model.
const pi = new URL('../src/pi.ts', import.meta.url).href
registerHooks({
  load(url, context, next) {
    if (url !== pi) return next(url, context)
    return { shortCircuit: true, format: 'module', source: `export * from '${pi}?original'; export { investigate } from '${import.meta.url}'` }
  },
})

export async function investigate({ db, dir, id, workspace, checkpoint, signal }) {
  const mode = db.prepare('SELECT requestId FROM runs WHERE id=?').get(id).requestId
  const tree = () => db.prepare("SELECT json_extract(data,'$.tree') tree FROM revisions WHERE runId=?").get(id).tree
  const before = tree()
  await workspace.write('quote.txt', '42')
  const snapshot = workspace.snapshot
  let candidate
  workspace.snapshot = async () => {
    const revision = await snapshot()
    candidate = revision.tree
    if (mode === 'revoke') db.prepare("UPDATE runs SET revokedAt=datetime('now') WHERE id=?").run(id)
    if (mode === 'stop') {
      writeFileSync(join(dir, id + '.waiting'), '')
      await once(signal, 'abort', { signal: AbortSignal.timeout(5000) })
    }
    return revision
  }
  let error
  try { await checkpoint() } catch (e) { error = e.name }
  finally { workspace.snapshot = snapshot }
  // Record the checkpoint before execute() saves separate terminal evidence in finally.
  writeFileSync(join(dir, id + '.checkpoint'), JSON.stringify({ before, candidate, saved: tree(), error, aborted: signal.aborted }))
  throw Error('检查点观测结束')
}
