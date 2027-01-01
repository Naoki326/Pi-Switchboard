import { StatementSync } from 'node:sqlite'

if (process.env.SWITCHBOARD_LAB !== '1') throw Error('仅用于隔离演练')
const run = StatementSync.prototype.run
StatementSync.prototype.run = function(this: StatementSync, ...args: Parameters<typeof run>) {
  const result = run.apply(this, args)
  if (/INSERT INTO artifact_versions/i.test(this.sourceSQL)) process.exit(83)
  return result
} as typeof run
