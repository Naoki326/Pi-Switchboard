import { mkdir, realpath, symlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'

// Read the lock from the selected clone, under Seatbelt, not from the host project.
export const nodeProbe = `node -e '
  const fs = require("node:fs")
  if (process.platform !== "darwin" || process.arch !== "arm64") throw Error("需要 darwin-arm64 Node.js")
  let hash = ""
  try { hash = require("node:crypto").createHash("sha256").update(fs.readFileSync("package-lock.json")).digest("hex") }
  catch (e) { if (e.code !== "ENOENT") throw e }
  process.stdout.write("ready" + hash)
'`

export async function offlineNode(work: string, node: string, hash: string) {
  const bin = dirname(node)
  const root = dirname(bin)
  const npm = join(root, 'lib/node_modules/npm')
  const modules = join(root, `switchboard-deps/darwin-arm64-${hash}/node_modules`)
  const link = join(dirname(work), 'node_modules')
  const home = join(dirname(work), 'home')
  if (await realpath(join(bin, 'npm')).catch(() => '') !== join(npm, 'bin/npm-cli.js')) {
    throw Error(`缺少配套 npm：${bin}/npm`)
  }
  const manifest = join(modules, '.package-lock.json')
  if (await realpath(manifest).catch(() => '') !== manifest) {
    throw Error(`缺少离线依赖：${modules}；按该版本锁文件运行 bash scripts/prepare-macos-node.sh`)
  }
  await mkdir(home, { mode: 0o700 })
  await symlink(modules, link)

  // Node resolves each component of the npm, bin and module links. Allow stat
  // on exact ancestors only, never directory listings or reads of siblings.
  const ancestors = new Set<string>()
  for (const path of [bin, npm, modules, work]) {
    for (let p = dirname(path); p !== '/'; p = dirname(p)) ancestors.add(p)
  }
  ancestors.add(bin)
  const params: string[] = []
  function param(path: string) {
    const name = `TOOL${params.length}`
    params.push('-D', `${name}=${path}`)
    return `(param "${name}")`
  }
  const profile = `
    (allow file-read-metadata ${[...ancestors].map(p => `(literal ${param(p)})`).join(' ')})
    (allow file-read* (literal ${param(link)}) (literal ${param(join(bin, 'npm'))}))
    (allow process-exec file-read* file-map-executable (subpath ${param(npm)}) (subpath ${param(modules)}))
    (allow file-read* file-write* (subpath ${param(home)}))`
  const env = {
    PATH: `${bin}:/bin:/usr/bin:${modules}/.bin`, HOME: home, TMPDIR: home,
    NODE_PATH: modules, npm_config_script_shell: '/bin/bash',
    npm_config_offline: 'true', npm_config_update_notifier: 'false',
  }
  return { params, profile, env }
}
