import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

// Trusted host side only. Darwin's private sandbox_check is variadic; on arm64
// the three fixed arguments must be declared. GLOBAL_NAME checks policy, not
// the existence of a Mach service. Never register or connect to these names.
const inspect = `
import ctypes as c, os, sys
check = c.CDLL('/usr/lib/libsandbox.dylib').sandbox_check
check.argtypes = [c.c_int, c.c_char_p, c.c_int]
listpids = c.CDLL('/usr/lib/libproc.dylib').proc_listpids
positive, negative = (c.c_char_p(s.encode('ascii')) for s in sys.argv[1:])
def allowed(pid, name):
    return check(pid, b'mach-lookup', 2, name)  # SANDBOX_FILTER_GLOBAL_NAME
if (allowed(os.getpid(), positive), allowed(os.getpid(), negative)) != (0, 0):
    sys.exit('sandbox_check host control failed')
pids = (c.c_int * 65536)()
size = listpids(4, os.getuid(), pids, c.sizeof(pids))  # PROC_UID_ONLY
if size <= 0 or size >= c.sizeof(pids) or size % c.sizeof(c.c_int):
    sys.exit('proc_listpids failed or truncated')
for pid in pids[:size // c.sizeof(c.c_int)]:
    if pid > 1 and allowed(pid, positive) == 0 and allowed(pid, negative) == 1 and allowed(pid, positive) == 0:
        print(pid)
`

export function commandIdentity() {
  const positive = `invalid.sb69.${randomUUID()}`
  const negative = `invalid.sb69.${randomUUID()}`
  return {
    params: ['-D', `POSITIVE=${positive}`, '-D', `NEGATIVE=${negative}`],
    members(supervisor: number) {
      // Isolated system Python: no project cwd, inherited env, site or user packages.
      const rows = execFileSync('/usr/bin/python3', ['-IBS', '-c', inspect, positive, negative], {
        cwd: '/', env: {}, encoding: 'utf8', timeout: 1000,
      })
      const ids = rows.trim().split('\n').map(Number)
      if (!ids.includes(supervisor) || ids.some(pid => !Number.isSafeInteger(pid) || pid <= 1)) {
        throw Error('无法验证本次沙盒身份')
      }
      return ids.filter(pid => pid !== supervisor)
    },
  }
}
