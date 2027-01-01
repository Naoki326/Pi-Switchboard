import { execFileSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Revision } from '../../src/model.ts'
import { historyPath } from '../../src/versions.ts'

export const original = {
  'index.html': '078c64fa0126636efb3ad828af82034260e5572d4d83ba3c5fb189daa34bc18d',
  'data.js': '91b708c941c156efd981eb42bd1ce899b8c9f1a532173bcb71b404b835b50934',
  'orders.js': '156b4f82e94934ce836d76c43c8971b7e396df10600ad64700c9e038417fba9c',
}

export function writeCopy(copy: string, files: Map<string, Buffer>) {
  for (const name of Object.keys(original)) {
    writeFileSync(join(copy, name), files.get(name)!, { flag: 'wx', mode: 0o400 })
  }
  chmodSync(copy, 0o500)
}

// Read only the three literal blobs, never check out or execute a delivered tree.
export async function readOrderTree(dir: string, root: string, tree: string, runId?: string) {
  if (!/^[a-f0-9]{40}$/.test(tree) || (runId !== undefined && !/^[a-f0-9-]{36}$/.test(runId))) throw Error('快照标识无效')
  const cwd = await historyPath(dir, root)
  const git = (...args: string[]) => execFileSync('/usr/bin/git', ['--git-dir=.', '--literal-pathspecs', ...args], {
    cwd, timeout: 5000, maxBuffer: 16 << 20, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
  })
  const ref = runId ? `refs/snapshots/${runId}/${tree}` : 'refs/snapshots/base'
  const mismatch = runId ? '执行快照不符' : '交付基准不符'
  let pinned
  try { pinned = git('show-ref', '--verify', '--hash', ref).toString().trim() }
  catch { throw Error(mismatch) }
  if (pinned !== tree || git('cat-file', '-t', tree).toString().trim() !== 'tree') throw Error(mismatch)
  const files = new Map<string, Buffer>()
  for (const name of Object.keys(original)) {
    const entry = git('ls-tree', '-z', tree, '--', name).toString()
    const hit = /^100(?:644|755) blob ([a-f0-9]{40})\t([^\0]+)\0$/.exec(entry)
    if (hit?.[2] !== name) throw Error(`快照缺少普通文件 ${name}`)
    files.set(name, git('cat-file', 'blob', hit[1]))
  }
  return files
}

export function checkSelection(input: Map<string, Buffer>, files: Map<string, Buffer>) {
  for (const [name, digest] of Object.entries(original)) {
    const bytes = input.get(name)!
    if (hash('sha256', bytes) !== digest) throw Error(`基准不是原版 A：${name}`)
    if (name !== 'orders.js' && !bytes.equals(files.get(name)!)) throw Error(`交付改变了 ${name}`)
  }
  const ordersSha256 = hash('sha256', files.get('orders.js')!)
  if (ordersSha256 === original['orders.js']) throw Error('orders.js 与 A 相同')
  return ordersSha256
}

export async function reviewCopy(dir: string, scratch: string, { root, tree, base }: Pick<Revision, 'root' | 'tree' | 'base'>, runId: string) {
  if (tree === base) throw Error('交付树未变')
  const input = await readOrderTree(dir, root, base)
  const files = await readOrderTree(dir, root, tree, runId)
  const ordersSha256 = checkSelection(input, files)
  const copy = mkdtempSync(join(scratch, 'order-export-copy-'))
  try {
    writeCopy(copy, files)
    return { copy, ordersSha256 }
  } catch (error) {
    rmSync(copy, { recursive: true })
    throw error
  }
}
