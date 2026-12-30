import { execFile } from 'node:child_process'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Revision } from './model.ts'
import { historyPath, describeRevision } from './versions.ts'

export interface CandidateInput {
  runId: string
  revision: Revision
  paths: string[]
}

// Import pinned objects, never a checkout, a host ref, or the working index.
export async function compose(dir: string, root: string, inputs: CandidateInput[]): Promise<Revision> {
  const cwd = join(dir, 'development', root)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '', GIT_ALLOW_PROTOCOL: 'file' })
  const git = (...args: string[]) => run(args)
  function run(args: string[], input = '') {
    return new Promise<string>((resolve, reject) => {
      const child = execFile('git', ['-c', 'core.quotePath=false', '-c', 'merge.renames=false', ...args], { cwd, env, maxBuffer: Infinity }, (error, out) => {
        if (args[0] === 'merge-tree' && error?.code === 1) {
          const paths = out.split('\0').slice(1).filter(Boolean)
          reject(Error(`合并冲突：${paths.join('、')}。请从原交付安排修正，重新采用并联调`))
        } else if (error) reject(error)
        else resolve(out)
      })
      child.stdin!.on('error', reject).end(input)
    })
  }
  const oid = (...args: string[]) => git(...args).then(s => s.trim())
  const commit = (tree: string, parent?: string) => oid('-c', 'user.name=Switchboard', '-c', 'user.email=switchboard@localhost',
    'commit-tree', tree, ...parent ? ['-p', parent] : [], '-m', tree)
  await mkdir(cwd)
  try {
    await git('init', '--bare', '--template=', '-q')
    await git('config', 'core.filemode', 'true')
    await git('config', 'core.ignorecase', 'false')
    await mkdir(join(cwd, 'info'), { recursive: true })
    // Do not let a project's union driver silently resolve overlapping edits.
    await writeFile(join(cwd, 'info', 'attributes'), '* !merge\n')
    const base = inputs[0].revision.base
    let tree = base
    for (const input of inputs) {
      const { revision, runId, paths } = input
      const origin = await historyPath(dir, revision.root)
      await git('-c', 'fetch.fsckObjects=true', 'fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head',
        origin, `refs/snapshots/base:refs/inputs/${runId}/base`, `refs/snapshots/${runId}/${revision.tree}:refs/inputs/${runId}/tree`)
      if (await oid('rev-parse', `refs/inputs/${runId}/base`) !== revision.base ||
          await oid('rev-parse', `refs/inputs/${runId}/tree`) !== revision.tree) throw Error('交付快照与实际版本不符')
      await git('read-tree', revision.base)
      const raw = (await git('diff-tree', '--raw', '-r', '-z', '--no-renames', '--no-abbrev', revision.base, revision.tree)).split('\0')
      const picked = new Set(paths)
      const entries = []
      for (let i = 0; i + 1 < raw.length; i += 2) {
        const name = raw[i + 1]
        if (!picked.delete(name)) continue
        const [, mode, , blob] = raw[i].split(' ')
        entries.push(`${mode} ${blob}\t${name}\0`)
      }
      if (picked.size) throw Error('采用文件不在实际交付差异中')
      await run(['update-index', '-z', '--index-info'], entries.join(''))
      const selected = await oid('write-tree')
      // update-index can silently drop a parent file when adding a path beneath it.
      const actual = (await git('diff-tree', '--name-only', '-r', '-z', '--no-renames', revision.base, selected)).split('\0').filter(Boolean)
      const extra = actual.filter(path => !paths.includes(path))
      if (extra.length) throw Error(`路径冲突：需要同时采用 ${extra.join('、')} 的变更，请核对文件范围`)
      if (tree === revision.base) tree = selected
      else {
        const start = await commit(revision.base)
        const left = await commit(tree, start)
        const right = await commit(selected, start)
        tree = (await git('merge-tree', '--write-tree', '--name-only', '-z', '--no-messages', left, right)).split('\0')[0]
      }
    }
    await git('update-ref', 'refs/snapshots/base', base)
    await git('update-ref', `refs/snapshots/${root}/${tree}`, tree)
    return await describeRevision(git, root, base, tree)
  } catch (error) {
    await rm(cwd, { recursive: true, force: true })
    throw error
  }
}
