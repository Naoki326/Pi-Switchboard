import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { historicalDeliveries } from './historical-deliveries.ts'
import { seed, report } from './artifact-fixture.ts'
import { launch, temporaryRoot } from './fixture.ts'

export const expected = [
  {
    "id": "733bac65-fe2e-4060-bd64-362e184839e2",
    "taskId": 5,
    "cycle": 0,
    "digest": "85f39c438fbf64bcedef7e030826527be2b147450bf5d0554498fbc7b8cb2f7c"
  },
  {
    "id": "3db4e8a5-aa85-4446-bbd0-7aca206867b0",
    "taskId": 8,
    "cycle": 0,
    "digest": "9d2a81e7bc9f68237f1eb65df7b41ce831ae6759a658a5c1b9f57d193a4aaf75"
  },
  {
    "id": "8f96a869-7867-4dee-a201-14a502adbfcc",
    "taskId": 8,
    "cycle": 0,
    "digest": "a899c2740c10261e5d0c2a5c847d6a89dc43caf08d39001e78fa105d80777bef"
  },
  {
    "id": "c98a5e07-8989-45d4-b178-9c1d02b86ce6",
    "taskId": 6,
    "cycle": 0,
    "digest": "d5bba5974d3e5fe538042d7b6c683a24d12370c4216161b3718efd95bf77ee69"
  }
]
type Row = { id: string; taskId: number; cycle: number; output: string }
export const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

export function verify(rows: Row[]) {
  assert.deepEqual(rows.map(({ id, taskId, cycle, output }) => ({ id, taskId, cycle, digest: sha(output) })), expected)
  return rows
}

export function samples(file = process.env.ARTIFACT_SAMPLES): Row[] {
  if (file) return verify(JSON.parse(readFileSync(file, 'utf8')))
  return [report, '{"notes":["修订甲"]}', '{"notes":["修订乙"]}', '短篇样例'].map((output, i) => ({
    id: 'example-' + i, taskId: expected[i].taskId, cycle: 0, output,
  }))
}

if (import.meta.main && process.argv[2] === '--extract') {
  const db = new DatabaseSync(process.argv[3], { readOnly: true })
  try {
    const lookup = db.prepare('SELECT id,taskId,cycle,output FROM deliveries WHERE id=? AND taskId=? AND cycle=?')
    const rows = expected.map(r => lookup.get(r.id, r.taskId, r.cycle) as Row)
    writeFileSync(process.argv[4], JSON.stringify(verify(rows)), { mode: 0o600, flag: 'wx' })
  } finally { db.close() }
}

export function checkDestination(path: string) {
  assert.equal(dirname(realpathSync(path)), realpathSync(tmpdir()))
  assert.match(realpathSync(path).split(/[/\\]/).at(-1)!, /^artifact-lab-\w+$/)
}

export async function baseline() {
  const rows = samples()
  const dir = temporaryRoot('artifact-lab-')
  checkDestination(dir)
  const app = await launch(dir)
  try {
    await seed(app)
    for (let i = 3; i <= 8; i++) assert.equal((await app.request('/tasks', { goal: '样本 ' + i })).id, i)
    const db = new DatabaseSync(join(dir, 'board.sqlite'))
    try {
      const insert = db.prepare(`INSERT INTO runs(id,requestId,taskId,cycle,executor,agentId,startedAt,endedAt,status,output)
        SELECT ?,?,?,?,executor,agentId,?,?,'succeeded',? FROM runs WHERE id='report'`)
      for (const [i, row] of rows.entries()) {
        const date = new Date(Date.now() - (rows.length - i) * 1000).toISOString()
        insert.run(row.id, row.id, row.taskId, row.cycle, date, date, row.output)
        historicalDeliveries(db, [row.id])
        const stored = db.prepare('SELECT output FROM deliveries WHERE taskId=? AND id=? AND cycle=?').get(row.taskId, row.id, row.cycle)
        assert.equal(sha(String(stored?.output)), sha(row.output))
      }
    } finally { db.close() }
    return { ...app, rows, real: !!process.env.ARTIFACT_SAMPLES }
  } catch (error) {
    await app.close()
    throw error
  }
}
