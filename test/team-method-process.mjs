import { tracingChannel } from 'node:diagnostics_channel'
import { appendFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

if (process.env.SWITCHBOARD_LAB !== '1') throw Error('仅用于隔离演练')
const dir = process.env.SWITCHBOARD_DIR
process.env.SWITCHBOARD_SLOTS = '1'
if (existsSync(join(dir, 'crash-at'))) await import('./continuation-crash.mjs')

// Observe the service's own Pi keepers. Never start or signal an execution here.
tracingChannel('child_process.spawn').end.subscribe(({ process: keeper }) => {
  const wsl = keeper.spawnargs.includes('pi-keeper.ts') && keeper.spawnargs.some(arg => arg.endsWith('/wsl-keeper.ts'))
  if (!wsl && !keeper.spawnargs.some(arg => arg.endsWith('/pi-keeper.ts'))) return
  const record = event => appendFileSync(join(dir, 'keepers.jsonl'), JSON.stringify({ pid: keeper.pid, ...event }) + '\n')
  function ready(message) {
    if (message?.type === 'ready') record({ ready: message.method?.worker })
  }
  if (wsl) keeper.once('spawn', () => {
    createInterface({ input: keeper.stdout }).on('line', line => {
      if (line.startsWith('3')) ready(JSON.parse(line.slice(1)))
    })
  })
  else keeper.on('message', ready)
  keeper.once('exit', code => record({ exit: code }))
})
