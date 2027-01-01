import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Instance } from '../src/workflows.ts'
import { submissionLab } from './submission-lab.ts'

for (const submit of [undefined, '核验是否通过']) test(`流程分支只看程序输出，不从提交用途推断：${submit ?? '仅步骤'}`, async t => {
  const { app, projectId, replies, requests } = await submissionLab(t, '程序的提交口径')
  const flow = await app.request('/workflows', { name: '交付证明', goal: '记录核验输出', enabled: true, steps: [
    { id: 'build', kind: 'program', agentId: 1, text: 'echo ready > result', verify: 'grep ready result', retries: 0, timeoutSeconds: 10, submit },
    { id: 'check', kind: 'branch', field: '', equals: '是否', yes: 'end', no: '' },
    { id: 'review', kind: 'agent', agentId: 2, text: '只解释上一项输出' },
  ] })
  replies.push('已读')
  const { taskId } = await app.request(`/workflows/${flow.id}/start`, { requestId: 'proof', revision: flow.revision, projectId, input: {} })
  const until = Date.now() + 30000
  for (;;) {
    const state: Instance = (await app.request('/workflows')).instances.find((i: Instance) => i.taskId === taskId)
    if (state.status === 'completed') {
      const log = JSON.stringify(state.log)
      assert.match(log, /条件不成立/)
      const input = JSON.stringify(requests[0].messages)
      if (submit) {
        assert.match(log, /已交付/)
        assert.match(input, /上一位成员的交付/)
      } else {
        assert.doesNotMatch(log, /已交付/)
        assert.doesNotMatch(input, /上一位成员的交付/)
        assert.match(input, /上一步的产物/)
      }
      return
    }
    if (Date.now() > until || state.status === 'failed') throw Error(JSON.stringify(state))
    await delay(80)
  }
})
