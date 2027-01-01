import type { Duplex, Readable, Writable } from 'node:stream'
import type { AssistantMessageEvent } from '@earendil-works/pi-ai'
import type { openPiIsolation } from './pi-isolate.ts'

type ModelStream = (signal: AbortSignal) => AsyncIterable<AssistantMessageEvent>
const limit = 4 * 1024 * 1024

function write(stream: Writable, frame: unknown) {
  const line = JSON.stringify(frame) + '\n'
  if (line.length > limit) throw Error('试单消息过长')
  return new Promise<void>((resolve, reject) => stream.write(line, error => error ? reject(error) : resolve()))
}

// Pi RPC is LF-delimited. Unicode line separators are ordinary message content.
function observe(stream: Readable, frame: (value: Record<string, unknown>) => void, fail: (error: Error) => void) {
  let pending = ''
  const broken = () => fail(Error('Pi 试单通道中断'))
  stream.on('error', broken).once('end', broken).once('close', broken)
  stream.setEncoding('utf8').on('data', chunk => {
    pending += chunk
    try {
      let end
      while ((end = pending.indexOf('\n')) !== -1) {
        if (end > limit) throw Error('试单消息过长')
        const value = JSON.parse(pending.slice(0, end))
        pending = pending.slice(end + 1)
        if (typeof value?.type !== 'string') throw Error('Pi 试单协议异常')
        frame(value)
      }
      if (pending.length > limit) throw Error('试单消息过长')
    } catch (error) { fail(error instanceof SyntaxError ? Error('Pi 试单协议异常') : error as Error) }
  })
}

async function relay(bridge: Duplex, request: ModelStream, signal: AbortSignal) {
  signal.throwIfAborted()
  let text = ''
  for await (const event of request(signal)) {
    signal.throwIfAborted()
    if (event.type === 'error' || event.type.startsWith('toolcall_')) throw Error('无工具试单未完成')
    if (event.type === 'text_delta') {
      text += event.delta
      if (text.length > limit) throw Error('试单回答过长')
      await write(bridge, { type: 'text_delta', delta: event.delta })
    }
    if (event.type === 'done') {
      const { message } = event
      if (event.reason !== 'stop' || message.stopReason !== 'stop' || !text.trim() ||
          message.content.some(part => part.type === 'toolCall') ||
          message.content.map(part => part.type === 'text' ? part.text : '').join('') !== text)
        throw Error('试单模型未返回完整回答')
      return { text, usage: message.usage }
    }
  }
  throw Error('试单模型流中断')
}

export async function trialRpc(open: typeof openPiIsolation, question: string,
    caller: AbortSignal, request: ModelStream) {
  const lifetime = AbortSignal.any([caller, AbortSignal.timeout(90_000)])
  lifetime.throwIfAborted()
  const pi = await open(lifetime)
  const revoked = new AbortController()
  const signal = AbortSignal.any([lifetime, revoked.signal])
  const ack = Promise.withResolvers<void>(), dispatch = Promise.withResolvers<void>()
  const receipt = Promise.withResolvers<string>()
  const id = crypto.randomUUID()
  let accepted = false, text = ''
  let phase: 'waiting' | 'streaming' | 'delivered' | 'answered' = 'waiting'
  const fail = (error: Error) => {
    revoked.abort(error)
    receipt.reject(error)
  }
  const stop = () => fail(lifetime.reason)
  lifetime.addEventListener('abort', stop, { once: true })
  pi.input.on('error', () => fail(Error('Pi 试单输入中断')))
  pi.exited.then(() => fail(Error('Pi 提前退出')), fail)
  observe(pi.bridge, frame => {
    if (accepted || frame.type !== 'trial' || frame.question !== question || Object.keys(frame).length !== 2)
      throw Error('试单派发不匹配')
    accepted = true
    dispatch.resolve()
  }, fail)
  observe(pi.output, event => {
    switch (event.type) {
      case 'response':
        if (event.id !== id || event.command !== 'prompt' || event.success !== true ||
            (event.data as { disposition?: unknown })?.disposition !== 'handled') throw Error('Pi 未接收试单')
        ack.resolve()
        break
      case 'message_update': {
        const part = event.assistantMessageEvent as { type: string; delta?: string }
        // text_start can precede the bridge request on the other pipe. It carries no answer.
        if (part.type === 'text_start' && phase === 'waiting') break
        if ((phase !== 'streaming' && phase !== 'delivered') || !['text_start', 'text_delta', 'text_end'].includes(part.type))
          throw Error('Pi 试单流异常')
        if (part.type === 'text_delta') {
          if (typeof part.delta !== 'string' || text.length + part.delta.length > limit) throw Error('Pi 试单流异常')
          text += part.delta
        }
        break
      }
      case 'message_end': {
        const message = event.message as { role: string; stopReason: string; content: { type: string; text: string }[] }
        if (message.role === 'user' || message.role === 'system') break
        if (phase !== 'delivered' || message.role !== 'assistant' || message.stopReason !== 'stop' || !text.trim() ||
            message.content.length !== 1 || message.content[0].type !== 'text' || message.content[0].text !== text)
          throw Error('Pi 试单回答不完整')
        phase = 'answered'
        break
      }
      case 'agent_settled':
        if (phase !== 'answered' || event.aborted !== false) throw Error('Pi 试单未正常收束')
        receipt.resolve(text)
        break
      case 'extension_error': case 'tool_execution_start': case 'auto_retry_start':
        throw Error('Pi 无工具试单运行失败')
    }
  }, fail)
  try {
    const sent = (async () => {
      signal.throwIfAborted()
      await write(pi.input, { type: 'prompt', id, message: '/literal ' + JSON.stringify({ message: question }) })
    })()
    const model = Promise.all([sent, ack.promise, dispatch.promise]).then(async () => {
      phase = 'streaming'
      const { text, usage } = await relay(pi.bridge, request, signal)
      signal.throwIfAborted()
      phase = 'delivered'
      await write(pi.bridge, { type: 'done', usage })
      return text
    })
    const [answer, received] = await Promise.all([model, receipt.promise])
    signal.throwIfAborted()
    if (received !== answer) throw Error('Pi 试单回执与模型回答不符')
  } catch (error) {
    revoked.abort()
    if (pi.input.writable) pi.input.write('{"type":"abort"}\n')
    throw error
  } finally {
    lifetime.removeEventListener('abort', stop)
    revoked.abort()
    pi.bridge.destroy()
    pi.input.end()
    await pi.close()
  }
  lifetime.throwIfAborted()
  return text.trim()
}
