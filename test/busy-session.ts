// Simulate Windows sharing violations at the filesystem boundary.
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
const busy = join(process.env.SWITCHBOARD_DIR!, 'busy')
const read = fs.readFileSync
fs.readFileSync = ((...args: Parameters<typeof read>) => {
  if (String(args[0]).endsWith('.jsonl') && fs.existsSync(busy)) {
    throw Object.assign(Error('writer busy'), { code: 'EBUSY' })
  }
  return read(...args)
}) as typeof read
syncBuiltinESMExports()
