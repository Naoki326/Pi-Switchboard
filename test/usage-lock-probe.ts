import { DatabaseSync, StatementSync } from 'node:sqlite'
import { join } from 'node:path'

if (process.env.SWITCHBOARD_LAB !== '1') throw Error('仅用于隔离演练')
// A short read transaction overlaps each reported sample, including retries, but
// never the business commits. Stop taking locks before the server handles disconnect.
const run = StatementSync.prototype.run
StatementSync.prototype.run = function(this: StatementSync, ...args: Parameters<typeof run>) {
  if (!this.sourceSQL.includes('INSERT INTO usage_samples') || !JSON.parse(String(args[3])).reported)
    return run.apply(this, args)
  const reader = new DatabaseSync(join(process.env.SWITCHBOARD_DIR!, 'board.sqlite'), { readOnly: true })
  try {
    reader.exec('BEGIN; SELECT count(*) FROM usage_samples')
    return run.apply(this, args)
  } finally { reader.close() }
} as typeof run
process.once('disconnect', () => { StatementSync.prototype.run = run })
