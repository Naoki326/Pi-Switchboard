import { DatabaseSync } from 'node:sqlite'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

if (process.env.SWITCHBOARD_LAB !== '1') throw Error('仅用于隔离演练')
const { when, condition, table = 'supervised_runs' } = JSON.parse(readFileSync(join(process.env.SWITCHBOARD_DIR, 'crash-at')))
function terminate() {
  // Windows reports SIGKILL as exit 1. Record the exact transaction first.
  const dir = process.env.SWITCHBOARD_DIR
  if (process.platform === 'win32') writeFileSync(join(dir, 'crashed-' + when), readFileSync(join(dir, 'crash-at')))
  process.kill(process.pid, 'SIGKILL')
}
const exec = DatabaseSync.prototype.exec
DatabaseSync.prototype.exec = function (sql) {
  const crash = sql === 'COMMIT' && this.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(table) && this.prepare(condition).get()
  if (crash && when === 'before') terminate()
  exec.call(this, sql)
  if ((crash && when === 'after') || (when === 'upgrade' && sql.includes('CREATE TABLE IF NOT EXISTS continuations'))) {
    terminate()
  }
}
