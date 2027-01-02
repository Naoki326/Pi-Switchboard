import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readOrderTree } from './files.ts'

const names = ['data.js', 'index.html', 'orders.js']

test('从正式交付引用读取字节，拒绝只有快照、替换提交和报告树不符', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'order-formal-test-')))
  t.after(() => rmSync(dir, { recursive: true }))
  const root = crypto.randomUUID(), runId = crypto.randomUUID()
  const cwd = join(dir, 'development', root)
  mkdirSync(cwd, { recursive: true })
  const git = (args: string[], input?: string) => execFileSync('git', ['--git-dir=.', ...args], { cwd, encoding: 'utf8', input,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' } }).trim()
  git(['init', '--bare', '--template=', '-q'])
  const makeTree = (label: string) => git(['mktree'], names.map(name => {
    const blob = git(['hash-object', '-w', '--stdin'], `${label}/${name}\n`)
    return `100644 blob ${blob}\t${name}\n`
  }).join(''))
  const base = makeTree('base'), target = makeTree('target')
  const createCommit = (tree: string, message: string) => git(['-c', 'user.name=Trial', '-c', 'user.email=trial@localhost',
    'commit-tree', tree, '-m', message])
  const commit = createCommit(target, 'formal')
  const delivery = { runId, commit }
  const ref = `refs/deliveries/${runId}`
  git(['update-ref', 'refs/snapshots/base', base])
  git(['update-ref', `refs/snapshots/${runId}/${target}`, target])
  await assert.rejects(readOrderTree(dir, root, target, delivery), /正式交付引用/)
  git(['update-ref', ref, createCommit(target, 'another commit of the same tree')])
  await assert.rejects(readOrderTree(dir, root, target, delivery), /正式交付引用/)
  git(['update-ref', ref, commit])
  await assert.rejects(readOrderTree(dir, root, base, delivery), /正式交付引用/)
  git(['update-ref', '-d', `refs/snapshots/${runId}/${target}`])
  const actual = await readOrderTree(dir, root, target, delivery)
  assert.deepEqual(Object.fromEntries(actual), Object.fromEntries(names.map(name => [name, Buffer.from(`target/${name}\n`)])))
})
