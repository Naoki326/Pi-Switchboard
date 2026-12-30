import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'

type Start = (args: string[]) => ChildProcessWithoutNullStreams

// One Linux keeper per workspace, also keeping WSL alive between tool calls.
// Its only input is the lifetime of the parent's pipe. Never discover or adopt
// directories: install the trap only after exclusive creation and pin the cwd.
const keeper = `
  set -eu
  # WSL sends HUP during pipe teardown, even mid-cleanup. The owner may
  # also disappear before the readiness byte can be delivered.
  trap '' HUP PIPE
  dir=$1
  /usr/bin/mkdir -m 700 -- "$dir"
  cd -P -- "$dir"
  exec 9<.
  check_root() {
    [[ ! -L "$dir" && . -ef "$dir" ]] || { echo '工作区目录已被替换，未继续清理' >&2; exit 1; }
  }
  owned=()
  cleanup() {
    /usr/bin/flock --exclusive 9 || exit 1
    check_root
    /usr/bin/rm -rf -- "\${owned[@]}" || exit 1
    check_root
    /usr/bin/rmdir -- "$dir"
  }
  check_root
  trap cleanup EXIT
  for name in work index; do
    /usr/bin/mkdir -m 700 -- "$name"
    owned+=("$name")
  done
  printf 1
  IFS= read -r _ || :
`

export async function openWorkspaceDirectory(start: Start) {
  const temp = '/tmp/switchboard.' + crypto.randomUUID()
  const child = start(['/bin/bash', '-p', '-c', keeper, 'workspace', temp])
  let error = ''
  child.stderr.on('data', chunk => { error += chunk })
  child.stdin.on('error', () => {}) // A failed keeper reports through close.
  const done = new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve() : reject(Error(error || `工作区回收进程退出 ${code}`)))
  })
  await Promise.race([
    once(child.stdout, 'data'),
    done.then(() => { throw Error('工作区未就绪') }),
  ])
  return {
    temp,
    // Even after the parent disappears, wait for in-flight sandbox users.
    start: (args: string[]) => start(['/usr/bin/flock', '--shared', '--close', temp + '/', ...args]),
    close() {
      child.stdin.end()
      return done
    },
  }
}
