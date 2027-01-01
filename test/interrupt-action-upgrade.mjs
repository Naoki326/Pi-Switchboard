import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'

assert.equal(process.env.SWITCHBOARD_LAB, '1')
assert.equal(process.env.HOME, process.env.SWITCHBOARD_DIR)
const exec = DatabaseSync.prototype.exec
DatabaseSync.prototype.exec = function (sql) {
  const result = exec.call(this, sql)
  if (/CREATE TABLE IF NOT EXISTS run_action_refs\b/.test(sql)) process.exit(79)
  return result
}
