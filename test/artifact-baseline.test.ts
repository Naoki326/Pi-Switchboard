import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { checkDestination, samples, verify } from './artifact-baseline.ts'
import { hallCommit, hallFiles, verifyHall } from './artifact-hall.ts'

test('禁止把工作目录当成临时库', () => assert.throws(() => checkDestination('.')))

test('样本校验拒绝错版与交叉工作', () => {
  const rows = samples()
  const swapped = rows.map(r => ({ ...r }))
  swapped[1].output = rows[2].output
  assert.throws(() => verify(swapped))
  swapped[1] = { ...rows[1], taskId: 5 }
  assert.throws(() => verify(swapped))
  if (process.env.ARTIFACT_SAMPLES) verify(rows)
})

test('固定提交的十张图、说明和两个源码文件必须齐备', t => {
  try {
    execFileSync('git', ['cat-file', '-e', hallCommit], { timeout: 5000 })
  } catch {
    return t.skip('没有固定历史提交')
  }
  const files = hallFiles()
  assert.equal(files.size, 13)
  assert.ok(files.delete('deliverables/hall/desktop-03-walk.png'))
  assert.throws(() => verifyHall(files))
})
