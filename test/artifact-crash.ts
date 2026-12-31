import { DatabaseSync, StatementSync } from 'node:sqlite'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'

if (process.env.SWITCHBOARD_LAB !== '1') throw Error('仅用于隔离演练')
const when = readFileSync(join(process.env.SWITCHBOARD_DIR!, 'crash-at'), 'utf8')
let inserted = false
const run = StatementSync.prototype.run
StatementSync.prototype.run = function(this: StatementSync, ...args: Parameters<typeof run>) {
  const result = run.apply(this, args)
  if (this.sourceSQL.startsWith('INSERT INTO artifacts(')) inserted = true
  return result
} as typeof run
const exec = DatabaseSync.prototype.exec
DatabaseSync.prototype.exec = function(sql) {
  if (inserted && sql === 'COMMIT' && when === 'before') process.exit(81)
  exec.call(this,sql)
  if (inserted && sql === 'COMMIT' && when === 'after') process.exit(82)
}
