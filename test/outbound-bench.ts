import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { cpus, loadavg } from 'node:os'
import { join, resolve } from 'node:path'
import { json } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { serve, temporaryRoot } from './fixture.ts'

// mkdir .baseline && git archive <baseline> src test web package.json | tar -x -C .baseline
// node test/outbound-bench.ts .baseline   (both exports resolve the same dependencies)
if (!process.argv[2]) throw Error('node test/outbound-bench.ts <baseline checkout>')
const baseline = await import(pathToFileURL(resolve(process.argv[2], 'test/fixture.ts')).href) as typeof import('./fixture.ts')
const observed: { arrived: number; finished?: number; bytes: number }[] = []
let active = 0, peak = 0
const server = createServer(async (req, res) => {
  const body = await json(req) as { model: string; messages: unknown[] }
  assert.equal(body.model, 'quote')
  assert.match(JSON.stringify(body.messages.at(-1)), /请核对报价/)
  const record: typeof observed[number] = { arrived: performance.now(), bytes: Number(req.headers['content-length']) }
  observed.push(record)
  peak = Math.max(peak, ++active)
  res.once('finish', () => { active--; record.finished = performance.now() })
  await delay(12)
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const chunk = { id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: 'quote',
    choices: [{ index: 0, delta: { role: 'assistant', content: '核对完成' }, finish_reason: 'stop' }] }
  res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
}).listen(0, '127.0.0.1')
await once(server, 'listening')
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
const preload = new URL('data:text/javascript,process.env.SWITCHBOARD_MODEL_LIMIT="1"')

async function block(start: typeof serve, managed: boolean) {
  const dir = temporaryRoot('outbound-bench-')
  const config = join(dir, 'pi-config')
  mkdirSync(config)
  writeFileSync(join(config, 'models.json'), JSON.stringify({ providers: { lab: {
    api: 'openai-completions', baseUrl, apiKey: 'loopback', models: [{ id: 'quote' }],
  } } }))
  const boot = performance.now()
  const app = await start(dir, config, true, false, undefined, preload)
  const startup = performance.now() - boot
  try {
    const { id: agentId } = await app.request('/agents', { name: '核对员', role: '核实材料', provider: 'lab', model: 'quote' })
    const samples = []
    for (let i = 0; i < 9; i++) {
      const before = observed.length
      const submitted = performance.now()
      const { id } = await app.request('/mail', { agentId, requestId: `sample-${i}`, question: '请核对报价。' })
      await app.request(`/mail/${id}/wake`, {})
      while (true) {
        const entry = (await app.request('/mail')).find((m: { id: number }) => m.id === id)
        if (entry.status === 'succeeded') { assert.equal(entry.answer, '核对完成'); break }
        assert.ok(['queued', 'running'].includes(entry.status) && performance.now() - submitted < 5000)
        await delay(5)
      }
      const elapsed = performance.now() - submitted
      assert.equal(observed.length, before + 1)
      const { arrived, finished, bytes } = observed[before]
      assert.ok(finished && arrived > submitted && bytes > 0)
      let queueMs: number | null = null
      if (managed) {
        const { requests } = await app.request(`/usage/mail/${id}`)
        assert.equal(requests.length, 1)
        assert.equal(requests[0].state, 'finished')
        queueMs = requests[0].sentAt - requests[0].queuedAt
      }
      if (i >= 3) samples.push({ submitToReceive: arrived - submitted, elapsed, model: finished - arrived, queueMs, bytes })
    }
    return { startup, samples }
  } finally { await app.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
}

async function measure() {
  type Block = Awaited<ReturnType<typeof block>>
  const base: Block[] = [], candidate: Block[] = []
  for (let round = 0; round < 5; round++) {
    base.push(await block(baseline.serve, false))
    candidate.push(await block(serve, true))
  }
  const summarize = (blocks: typeof base) => {
    const times = blocks.flatMap(b => b.samples.map(x => x.submitToReceive)).sort((a, b) => a - b)
    assert.equal(times.length, 30)
    return { p95: times[28], median: (times[14] + times[15]) / 2, min: times[0], max: times[29], blocks }
  }
  const before = summarize(base), after = summarize(candidate)
  const budget = 1.2 * before.p95 + 100
  console.log(JSON.stringify({ node: process.version, platform: process.platform, cores: cpus().length, load: loadavg(),
    before, after, budget, peak, requests: observed.length }))
  assert.equal(peak, 1)
  assert.equal(observed.length, 90)
  assert.ok(after.p95 <= budget)
}
try { await measure() } finally { server.closeAllConnections(); server.close() }
