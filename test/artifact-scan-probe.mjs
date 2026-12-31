import processes from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { subscribe } from 'node:diagnostics_channel'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

const probe = new URL(import.meta.url)
const dir = probe.searchParams.get('dir') ?? process.env.SWITCHBOARD_DIR
// The macOS workspace keeper starts with an empty execArgv and scans on behalf of the server.
if (process.platform === 'darwin' && !probe.search) {
  probe.searchParams.set('dir', dir)
  const fork = processes.fork
  processes.fork = (file, args, options) => String(file).endsWith('/development.ts')
    ? fork(file, args, { ...options, execArgv: ['--import', probe.href] })
    : fork(file, args, options)
  syncBuiltinESMExports()
}
function count(event) {
  appendFileSync(join(dir, 'catalog-events'), event + '\n')
}
subscribe('tracing:child_process.spawn:start', ({ options }) => {
  if (options.args.includes('ls-files')) count('scan')
  if (options.args.includes('ls-tree')) count('tree')
})
subscribe('http.server.request.start', ({ request }) => {
  const path = request.url.split('?')[0]
  if (path.endsWith('/report')) count('report')
  if (path.includes('/views')) count('views')
})
