import { reject, type Git, type GitCommit, type GitRef } from './git-workbench.ts'

const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const namespaces = [['refs/heads/', 'local'], ['refs/remotes/', 'remote'], ['refs/tags/', 'tag']] as const

export async function references(git: Git): Promise<GitRef[]> {
  const refs: GitRef[] = []
  const format = '%(refname)%00%(objecttype)%00%(objectname)%00%(*objecttype)%00%(*objectname)%00%(symref)'
  const output = await git(['for-each-ref', '--format=' + format, ...namespaces.map(([prefix]) => prefix)])
  for (const line of output.split('\n')) {
    const [ref, type, oid, peeled, target, symbolic] = line.split('\0')
    const namespace = namespaces.find(([prefix]) => ref.startsWith(prefix))
    if (!namespace || symbolic) continue
    const id = type === 'commit' ? oid : peeled === 'commit' ? target : undefined
    if (id) refs.push({ kind: namespace[1], name: ref.slice(namespace[0].length), id })
  }
  return refs
}

// Accept commits from the visible history, not arbitrary revision expressions or dangling objects.
export async function visibleCommit(git: Git, id: unknown): Promise<string> {
  if (typeof id !== 'string' || !objectId.test(id)) reject('请选择完整提交 ID')
  const tip = await git(['for-each-ref', '--count=1', '--format=%(refname)', '--contains=' + id,
    ...namespaces.map(([prefix]) => prefix)], '提交不存在')
  if (!tip) await git(['merge-base', '--is-ancestor', id, 'HEAD'], '此提交不在仓库历史中')
  return id
}

// Page boundaries limit individual responses, not the depth of history a user can inspect.
export async function historyPage(git: Git, head: string | null, offset: number, focus?: string) {
  const size = 80
  if (!Number.isSafeInteger(offset) || offset < 0) reject('提交历史位置无效')
  const roots = focus ? [await visibleCommit(git, focus)] : ['--branches', '--remotes', '--tags', ...(head ? [head] : [])]
  const output = await git(['log', '--topo-order', '--no-show-signature', '--no-notes', '--no-color', '-z',
    '--skip=' + offset, '-n', String(size + 1), '--format=%H%x00%P%x00%cI%x00%an%x00%s', ...roots, '--'])
  const parts = output.split('\0')
  const log: GitCommit[] = []
  for (let i = 0; i < parts.length - 1; i += 5) {
    const [id, parents, date, author, title] = parts.slice(i, i + 5)
    if (!objectId.test(id) || title === undefined) reject('无法读取提交历史')
    log.push({ id, parents: parents ? parents.split(' ') : [], date, author, title })
  }
  return { log: log.slice(0, size), more: log.length > size }
}
