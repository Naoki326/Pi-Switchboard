import assert from 'node:assert/strict'
import test from 'node:test'
import { observe } from './run.ts'

// Negative API observations only. No model responses, formal receipts or writes.
function terminal(board: object[], submission?: object, revision: string | null = null) {
  const run = { id: 'attempt', status: 'succeeded', revision, submission }
  return observe({ async request(path, body) {
    assert.equal(body, undefined)
    if (path === '/tasks') return [{ id: 1, board, runs: [run], reviews: [] }]
    assert.equal(path, '/runs/attempt/report')
    if (revision) throw Error('缺失版本记录')
    return { events: [], output: '不是判定提交或待决问题的依据' }
  } }, 1, run.id)
}

test('有树号但没有提交和可核报告，保留证据不取材', async () => {
  const revision = '778a94fd3d6e3821378d0766788b96b9ee9dce37'
  assert.partialDeepStrictEqual(await terminal([], undefined, revision), { kind: 'EVIDENCE', revision })
})

test('阶段稿即使没有代码也保留提交编号和缺口，不列作试用候选', async () => {
  const submission = { id: 'draft', kind: 'stage', gaps: ['缺少核对材料'] }
  assert.partialDeepStrictEqual(await terminal([], submission), {
    kind: 'STAGE', submission: 'draft', gaps: ['缺少核对材料'],
  })
})

test('未答问题保留原工作、提问执行和问题，不用输出文字代替', async () => {
  const question = { kind: 'question', id: 7, runId: 'attempt', text: '缺少哪个输入？', answer: null }
  assert.partialDeepStrictEqual(await terminal([question, { ...question, id: 8, environmentResolvedAt: 'resolved' }]), {
    kind: 'PENDING', taskId: 1, questions: [{ id: 7, runId: 'attempt', text: '缺少哪个输入？' }],
  })
})
