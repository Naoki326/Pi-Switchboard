import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'

type Start = (args: string[]) => ChildProcessWithoutNullStreams

const subdirectories = ['work', 'index', 'overlay']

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
  for name in ${subdirectories.join(' ')}; do
    /usr/bin/mkdir -m 700 -- "$name"
    owned+=("$name")
  done
  printf 1
  IFS= read -r _ || :
`

export async function openWorkspaceDirectory(start: Start) {
  const temp = '/var/tmp/switchboard.' + crypto.randomUUID()
  const [work, index, overlay] = subdirectories.map(name => `${temp}/${name}`)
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
  // Lock both directories when a sandbox uses a Run and its shared baseline.
  // Even after the parent disappears, both keepers wait for in-flight users.
  const lock = (args: string[]) => ['/usr/bin/flock', '--shared', '--close', temp + '/', ...args]
  return {
    temp, lock, work, index, overlay,
    start: (args: string[]) => start(lock(args)),
    close() {
      child.stdin.end()
      return done
    },
  }
}

type Directory = Awaited<ReturnType<typeof openWorkspaceDirectory>>
const baselines = new Map<string, { ready: Promise<Directory>; users: number }>()

// Reserve before awaiting the first checkout. The baseline has its own keeper,
// independent of the Run that happened to open it first.
export async function acquireBaseline(key: string, prepare: () => Promise<Directory>) {
  const shared = baselines.get(key) ?? { ready: prepare(), users: 0 }
  baselines.set(key, shared)
  shared.users++
  const directory = await shared.ready.catch(error => {
    if (--shared.users === 0) baselines.delete(key)
    throw error
  })
  return {
    lower: directory.work, lock: directory.lock,
    async release() {
      if (--shared.users === 0) {
        baselines.delete(key)
        await directory.close()
      }
    },
  }
}
