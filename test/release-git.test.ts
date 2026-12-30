import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareIntegration } from '../src/release-git.ts'
import { commitDelivery } from '../src/versions.ts'

const plan = { repo: 'Naoki326/Pi-Switchboard', branch: 'master', stewardId: 5, steward: '周序' }
const job = { id: crypto.randomUUID(), taskId: 7, revision: { tree: 'a'.repeat(40) } }
const file = (body: string) => ({ data: Buffer.from(body), mode: 0o644 })
function project(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(),'sb-git-'))
  t.after(() => rmSync(dir,{ recursive: true, force: true }))
  const cwd = join(dir,'project'), stage = join(dir,'stage')
  mkdirSync(cwd); mkdirSync(stage)
  const git = (...args: string[]) => execFileSync('git',args,{ cwd,encoding: 'utf8' }).trim()
  git('init','--template=','-q','-b','master')
  git('config','user.name','tester'); git('config','user.email','test@localhost'); git('config','core.autocrlf','false')
  writeFileSync(join(cwd,'a.txt'),'a'); writeFileSync(join(cwd,'b.txt'),'b')
  git('add','.'); git('commit','-qm','initial')
  const original = new Map([['a.txt',file('a')],['b.txt',file('b')]])
  const merged = new Map([['a.txt',file('change')],['中文 图片.png',file('abc\0')]])
  return { cwd, stage, git, original, merged }
}

test('交付提交链接私有历史起点和上一交付，不更改当前项目分支', async t => {
  const { git, cwd } = project(t)
  const before = git('rev-parse','HEAD')
  const base = git('write-tree')
  writeFileSync(join(cwd,'a.txt'),'first'); git('add','a.txt')
  const tree = git('write-tree'), id = crypto.randomUUID()
  const version = { base,tree,patch:'',root:id,files:['a.txt'] }
  const run = async (...args: string[]) => git(...args)
  const commit = await commitDelivery(run,3,id,version)
  assert.equal(git('rev-parse',`refs/deliveries/${id}^{tree}`),tree)
  assert.equal(git('rev-parse',commit+'^^{tree}'),base)
  const next = await commitDelivery(run,3,crypto.randomUUID(),version,{...version,commit})
  assert.equal(git('rev-parse',next+'^'),commit)
  assert.equal(git('rev-parse','HEAD'),before)
})

test('只集成验证过的源码字节；提交包含工作、发布和版本，且可回滚分支及暂存区', async t => {
  const { cwd, stage, git, original, merged } = project(t)
  const before = git('rev-parse','HEAD')
  const tx = await prepareIntegration(cwd,stage,original,merged,job,plan)
  assert.equal(git('rev-parse','HEAD'),before)
  await tx.check(); await tx.install()
  assert.equal(git('rev-parse','HEAD'),tx.result.commit)
  assert.equal(git('rev-parse','HEAD^'),before)
  assert.equal(git('diff','--cached','--name-only'),'')
  assert.equal(git('show','HEAD:a.txt'),'change')
  assert.equal(git('show','HEAD:中文 图片.png'),'abc\0')
  assert.equal(git('ls-tree','HEAD','b.txt'),'')
  assert.ok(git('log','-1','--format=%B').includes(job.id))
  assert.equal(tx.result.pushed,false)
  await tx.rollback()
  assert.equal(git('rev-parse','HEAD'),before)
  assert.equal(git('status','--porcelain'),'')
})

test('暂存、未跟踪、预检后改动和分支变化不会被提交或覆盖', async t => {
  const { cwd, stage, git, original, merged } = project(t)
  const attempt = () => prepareIntegration(cwd,stage,original,merged,job,plan)
  original.set('unrelated',file('private')); await assert.rejects(attempt,/未提交/); original.delete('unrelated')
  original.set('a.txt',file('dirty')); await assert.rejects(attempt,/未提交/); original.set('a.txt',file('a'))
  const tx = await attempt()
  git('switch','-qc','another'); await assert.rejects(tx.install,/分支/); git('switch','-q','master')
  writeFileSync(join(cwd,'a.txt'),'mine'); git('add','a.txt')
  await assert.rejects(tx.install,/暂存区/)
  await assert.rejects(attempt,/暂存区/)
  assert.equal(git('show',':a.txt'),'mine')
})
