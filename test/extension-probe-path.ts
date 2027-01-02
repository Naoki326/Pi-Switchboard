import { execFileSync } from 'node:child_process'

// A literal C:\... is a relative scratch filename to a Linux worker, not a host probe.
export function hostProbePath(path: string) {
  if (process.platform !== 'win32') return path
  return execFileSync('wsl.exe', ['-d', 'Ubuntu', '--exec', '/usr/bin/wslpath', '-a', path], {
    encoding: 'utf8', env: { MSYS_NO_PATHCONV: '1' },
  }).trimEnd()
}
