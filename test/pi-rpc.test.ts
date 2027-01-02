import assert from 'node:assert/strict'
import { once } from 'node:events'
import { duplexPair, PassThrough } from 'node:stream'
import test from 'node:test'
import type { AssistantMessage, AssistantMessageEvent } from '@earendil-works/pi-ai'
import { trialRpc } from '../src/pi-rpc.ts'
import { openPiIsolation } from '../src/pi-isolate.ts'

const question = '/skill:literal\n原文\u2029不展开'
const answer = '收到\u2028正文'
const final: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: answer }],
  api: 'openai-completions', model: 'example', provider: 'lab', timestamp: 1, stopReason: 'stop',
  usage: { input: 3, output: 2, totalTokens: 5, cacheRead: 0, cacheWrite: 0,
    cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } } }

async function* provider(): AsyncIterable<AssistantMessageEvent> {
  yield { type: 'text_delta', delta: answer, partial: final, contentIndex: 0 }
  yield { type: 'done', message: final, reason: 'stop' }
}

test('隔离的原生 Pi 通过固定桥往返命令形原文和 Unicode 分隔符', { timeout: 12000 }, async () => {
  const result = trialRpc(openPiIsolation, question, AbortSignal.timeout(7000), provider)
  if (!['darwin', 'linux', 'win32'].includes(process.platform)) await assert.rejects(result, /Pi 隔离不可用/)
  else assert.equal(await result, answer)
})

function line(frame: unknown) { return JSON.stringify(frame) + '\n' }
function fixture() {
  const input = new PassThrough(), output = new PassThrough()
  const [bridge, peer] = duplexPair()
  const exit = Promise.withResolvers<number | null>()
  const commands: { type: string; id: string; message: string }[] = []
  input.on('data', chunk => commands.push(JSON.parse(chunk)))
  let closed = 0
  const open = async () => ({ input, output, bridge, exited: exit.promise, async close() {
    ++closed
    exit.resolve(0)
    output.end()
  } })
  function acknowledge() {
    output.write(line({ type: 'response', command: 'prompt', id: commands[0].id, success: true, data: { disposition: 'handled' } }))
  }
  const receive = () => peer.write(line({ type: 'trial', question }))
  const delta = (text = answer) => output.write(line({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } }))
  const end = () => output.write(line({ type: 'message_end', message: final }))
  const settle = () => output.write(line({ type: 'agent_settled', aborted: false }))
  return { input, output, commands, peer, open, acknowledge, receive, delta, end, settle, exit, closed: () => closed }
}

test('RPC 的命令、原文、流片、终止与宿主一致才返回回答', async () => {
  const pi = fixture()
  const written = once(pi.input, 'data')
  const result = trialRpc(pi.open, question, AbortSignal.timeout(2000), provider)
  await written
  assert.equal(pi.commands[0].type, 'prompt')
  assert.equal(pi.commands[0].message, '/literal ' + JSON.stringify({ message: question }))
  const done = Promise.withResolvers<void>()
  const events: unknown[] = []
  pi.peer.on('data', chunk => {
    const event = JSON.parse(chunk)
    events.push(event)
    if (event.type === 'done') done.resolve()
  })
  pi.output.write(line({ type: 'message_update', assistantMessageEvent: { type: 'text_start' } }))
  pi.receive()
  pi.acknowledge()
  await done.promise
  assert.deepEqual(events, [{ type: 'text_delta', delta: answer }, { type: 'done', usage: final.usage }])
  pi.delta()
  pi.end()
  pi.settle()
  assert.equal(await result, answer)
  assert.equal(pi.closed(), 1)
})

test('Pi 已收束但仍在回收时停止，不交回已撤销的回答', async () => {
  const pi = fixture()
  const stop = new AbortController()
  const closing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const written = once(pi.input, 'data')
  const result = trialRpc(async () => {
    const box = await pi.open()
    return { ...box, async close() {
      closing.resolve()
      await release.promise
      await box.close()
    } }
  }, question, stop.signal, provider)
  await written
  pi.peer.on('data', chunk => {
    if (JSON.parse(chunk).type === 'done') { pi.delta(); pi.end(); pi.settle() }
  })
  pi.acknowledge()
  pi.receive()
  await closing.promise
  stop.abort()
  release.resolve()
  await assert.rejects(result, { name: 'AbortError' })
  assert.equal(pi.closed(), 1)
})

test('有命令确认、工具自报或伪造的 RPC 答案都不能单独触发出口', async () => {
  for (const attempt of ['exit', 'spoof', 'tool', 'wrong', 'duplicate', 'preplay']) {
    const pi = fixture()
    const written = once(pi.input, 'data')
    let sent = 0
    const result = trialRpc(pi.open, question, AbortSignal.timeout(1500), () => { ++sent; return provider() })
    await written
    pi.acknowledge()
    switch (attempt) {
      case 'exit': pi.exit.resolve(0); break
      case 'spoof': pi.peer.write(line({ type: 'trial', question, owner: 'trial', provider: 'lab' })); break
      case 'tool': pi.output.write(line({ type: 'tool_execution_start', question })); break
      case 'wrong': pi.peer.write(line({ type: 'trial', question: '另一次试单' })); break
      case 'duplicate': pi.receive(); pi.receive(); break
      case 'preplay': pi.delta(); pi.end(); pi.settle(); pi.receive(); break
    }
    await assert.rejects(result, error => error instanceof Error && error.name !== 'TimeoutError', attempt)
    assert.equal(sent, 0, attempt)
    assert.equal(pi.closed(), 1)
  }
})

test('取消、断流与早退都撤销在途派发，旧桥不能重发', async () => {
  for (const mode of ['cancel', 'bridge', 'exit', 'rpc', 'repeat']) {
    const pi = fixture()
    const stop = new AbortController()
    const written = once(pi.input, 'data')
    const started = Promise.withResolvers<AbortSignal>()
    let calls = 0
    const result = trialRpc(pi.open, question, stop.signal, async function* (signal) {
      ++calls
      started.resolve(signal)
      await once(signal, 'abort')
      yield* provider()
    })
    await written
    pi.acknowledge()
    pi.receive()
    const live = await started.promise
    switch (mode) {
      case 'cancel': stop.abort(); break
      case 'bridge': pi.peer.end(); break
      case 'exit': pi.exit.resolve(0); break
      case 'rpc': pi.output.end('{"type":'); break
      case 'repeat': pi.receive(); break
    }
    await assert.rejects(result)
    assert.equal(live.aborted, true)
    assert.deepEqual(pi.commands.map(c => c.type), ['prompt', 'abort'])
    assert.equal(pi.closed(), 1)
    assert.equal(pi.peer.readableLength, 0)
    assert.equal(calls, 1)
  }
})

test('模型无终止、工具调用、半截回答、缺收束和伪造终止都不能当成功', async () => {
  for (const mode of ['truncated', 'tool', 'partial', 'unsettled', 'mismatch', 'aborted', 'bad-id']) {
    const pi = fixture()
    const written = once(pi.input, 'data')
    const result = trialRpc(pi.open, question, AbortSignal.timeout(2000), async function* () {
      if (mode === 'truncated') return
      if (mode === 'tool') {
        yield { type: 'toolcall_start', contentIndex: 0, partial: final }
        return
      }
      yield* provider()
    })
    await written
    pi.peer.on('data', chunk => {
      if (JSON.parse(chunk).type !== 'done') return
      const text = mode === 'mismatch' ? '别的答案' : answer
      pi.delta(text)
      if (mode === 'partial') return pi.output.end()
      pi.output.write(line({ type: 'message_end', message: { ...final, content: [{ type: 'text', text }] } }))
      if (mode === 'unsettled') return pi.output.end(line({ type: 'agent_end' }))
      pi.output.write(line({ type: 'agent_settled', aborted: mode === 'aborted' }))
    })
    pi.receive()
    if (mode === 'bad-id') pi.output.write(line({ type: 'response', id: 'stale', command: 'prompt', success: true }))
    else pi.acknowledge()
    await assert.rejects(result, error => error instanceof Error && error.name !== 'TimeoutError', mode)
  }
})
