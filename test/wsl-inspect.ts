import { execFileSync } from 'node:child_process'

// Inspect the Linux process tree independently of wsl.exe and the Windows host.
export function inspectWsl(root: string): { pids: string[]; exists: boolean } {
  const script = `
    const fs = require('node:fs'), root = process.argv[1]
    const pids = fs.readdirSync('/proc').filter(pid => {
      if (!/^\\d+$/.test(pid)) return false
      try { return fs.readlinkSync('/proc/' + pid + '/cwd').replace(/ \\(deleted\\)$/, '') === root + '/work' } catch { return false }
    })
    console.log(JSON.stringify({ pids, exists: fs.existsSync(root) }))`
  return JSON.parse(execFileSync('wsl.exe', ['-d', 'Ubuntu', '--exec', '/var/lib/pi-switchboard/runtime/bin/node', '-e', script, root],
    { encoding: 'utf8', timeout: 3000 }))
}
