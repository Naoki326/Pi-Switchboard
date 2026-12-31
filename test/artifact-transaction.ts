import { DatabaseSync, StatementSync } from 'node:sqlite'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

if (process.env.SWITCHBOARD_LAB !== '1') throw Error('仅允许隔离测试')
const exec = DatabaseSync.prototype.exec
const run = StatementSync.prototype.run
let start = 0, acquired = 0, finished = ''
DatabaseSync.prototype.exec = function(sql) {
  if (sql === 'BEGIN IMMEDIATE') {
    finished = ''
    start = performance.now()
  }
  exec.call(this, sql)
  if (sql === 'BEGIN IMMEDIATE') acquired = performance.now()
  if (sql === 'COMMIT' && finished) {
    const end = performance.now()
    const delivery = this.prepare('SELECT id FROM deliveries WHERE id=?').get(finished)
    const visible = delivery?.id === finished ? process.hrtime.bigint().toString() : undefined
    appendFileSync(join(process.env.SWITCHBOARD_DIR!, 'timing.jsonl'),
      JSON.stringify({ id: finished, visible, lock: acquired - start, held: end - acquired, total: end - start }) + '\n')
    finished = ''
  }
}
StatementSync.prototype.run = function(this: StatementSync, ...values: Parameters<typeof run>) {
  const result = run.apply(this, values)
  if (this.sourceSQL.startsWith('UPDATE runs SET status = ?, endedAt = ?, error = ?, deliveryCommit = ?')) {
    finished = String(values.at(-1))
  }
  return result
} as typeof run
