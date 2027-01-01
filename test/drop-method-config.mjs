import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const dir = process.env.SWITCHBOARD_DIR
if (process.env.SWITCHBOARD_LAB !== '1' || process.env.PI_CODING_AGENT_DIR !== join(dir, 'pi-config')) throw Error('仅用于隔离演练')
const prepare = DatabaseSync.prototype.prepare
DatabaseSync.prototype.prepare = function (sql) {
  const statement = prepare.call(this, sql)
  if (!sql.includes('INSERT INTO session_handoffs')) return statement
  DatabaseSync.prototype.prepare = prepare
  const run = statement.run.bind(statement)
  statement.run = (...args) => {
    const result = run(...args)
    const file = join(dir, 'pi-config', 'models.json')
    const config = JSON.parse(readFileSync(file, 'utf8'))
    const fault = new URL(import.meta.url).searchParams.get('fault')
    if (fault === 'missing') delete config.providers.lab
    else if (fault === 'key') delete config.providers.lab.apiKey
    writeFileSync(file, fault === 'invalid' ? '{' : JSON.stringify(config))
    return result
  }
  return statement
}
