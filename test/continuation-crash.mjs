import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

if (process.env.SWITCHBOARD_LAB !== '1') throw Error('仅用于隔离演练')
const { when, condition, table = 'supervised_runs' } = JSON.parse(readFileSync(join(process.env.SWITCHBOARD_DIR, 'crash-at')))
const exec = DatabaseSync.prototype.exec
DatabaseSync.prototype.exec = function (sql) {
  const crash = sql === 'COMMIT' && this.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(table) && this.prepare(condition).get()
  if (crash && when === 'before') process.kill(process.pid, 'SIGKILL')
  exec.call(this, sql)
  if ((crash && when === 'after') || (when === 'upgrade' && sql.includes('CREATE TABLE IF NOT EXISTS continuations'))) {
    process.kill(process.pid, 'SIGKILL')
  }
}
