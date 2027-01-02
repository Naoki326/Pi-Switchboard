// Explicit, billable integration test. Never picked up by the test runner.
import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { serve, temporaryRoot } from '../test/fixture.ts'

const [provider, model] = process.argv.slice(2)
if (!provider || !model) throw Error('用法：node experiments/pi-live.ts <Pi 提供方> <模型 ID>')
const dir = temporaryRoot('switchboard-live-')
const selected = `${provider}/${model}`
const preload = new URL('data:text/javascript,' + encodeURIComponent(`process.env.SWITCHBOARD_LAB_MODEL=${JSON.stringify(selected)}`))
const app = await serve(dir, getAgentDir(), true, false, undefined, preload)
try {
  const { id: agentId } = await app.request('/agents', { name: '核对员', role: '核对订单编号', provider, model })
  const [a, b, c] = [randomInt(100, 200), randomInt(200, 300), randomInt(300, 400)]
  const question = `仅口头回答，不调用工具。原表订单编号 ${a},${b},${c}，导出结果 ${a},${c},${c}。只回答漏掉和重复的编号，格式：漏 X，重复 Y。`
  const { id } = await app.request('/mail', { requestId: crypto.randomUUID(), agentId, question })
  await app.request(`/mail/${id}/wake`, {})
  const signal = AbortSignal.timeout(90000)
  for (;;) {
    const mail = (await app.request('/mail')).find((m: { id: number }) => m.id === id)
    if (!['running', 'queued'].includes(mail.status)) {
      const { requests, single } = await app.request(`/usage/mail/${id}`)
      const attempts = requests.map(({ state, status }: { state: string; status: number }) => ({ state, status }))
      console.log(JSON.stringify({ selected, id, dir, status: mail.status, attempts, tokens: single.total, expected: [b, c],
        answerIds: mail.answer?.match(/\d+/g) }))
      assert.equal(mail.status, 'succeeded')
      assert.equal(attempts.at(-1)?.state, 'finished')
      assert.deepEqual(mail.answer.match(/\d+/g), [String(b), String(c)])
      break
    }
    await delay(200, undefined, { signal })
  }
} finally { await app.close() }
