// NODE_EXTRA_CA_CERTS is scoped to this client, not the workbench or test runner.
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { networkConfig } from '../src/capabilities.ts'
import { sessionRuntime } from '../src/network.ts'
import { outbound } from '../src/outbound.ts'

const [dir, mode, origin] = process.argv.slice(2)
assert.match(origin, /^https:\/\/127\.0\.0\.1:\d+$/)
const config = networkConfig(dir)
assert.equal(config.mode, mode)
const owner = { kind: 'run', id: 'codex-' + mode } as const
const db = new DatabaseSync(':memory:')
const signal = AbortSignal.timeout(5000)
const runtime = await sessionRuntime(config, db, owner, signal)
try {
  const model = runtime.getModel('lab', 'scout')!
  assert.equal(model.api, 'openai-codex-responses')
  assert.equal(model.baseUrl, origin)
  const stream = runtime.streamSimple(model, {
    messages: [{ role: 'user', content: '本地传输核对', timestamp: Date.now() }],
  }, { signal, maxRetries: 0 })
  let text = ''
  for await (const event of stream) if (event.type === 'text_delta') text += event.delta
  const result = await stream.result()
  assert.equal(result.api, model.api)
  assert.equal(result.stopReason, mode === 'direct' ? 'stop' : 'error')
  assert.equal(text, mode === 'direct' ? '回环答复' : '')
  const attempts = outbound(db).history(owner)
  assert.deepEqual(attempts.map(a => [a.source, a.state, a.status]), [
    [origin, mode === 'direct' ? 'finished' : 'failed', mode === 'direct' ? 200 : null],
  ])
  assert.equal(attempts[0].sentAt !== null, mode === 'direct')
  assert.ok(!/lab\.[\w+/=-]+\.lab|Bearer /.test(JSON.stringify([result, outbound(db).report(owner)])))
  console.log(`${result.api} ${result.stopReason}, ledger ${attempts[0].state}, sent ${attempts[0].sentAt !== null}`)
} finally {
  await runtime.dispose()
  db.close()
}
