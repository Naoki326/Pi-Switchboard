import { Socket } from 'node:net'
import { createCodemodeExtension, createEditToolDefinition } from '@earendil-works/pi-coding-agent'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'

// This extension is loaded alone from the read-only Pi package. No named listener or fallback provider.
export default function install(pi) {
  if (process.argv.includes('--session')) return execution(pi)
  let used = false
  pi.registerCommand('literal', {
    description: '发送本次试单原文',
    handler(args) {
      const { message } = JSON.parse(args)
      if (typeof message !== 'string' || !message.trim()) throw Error('试单内容为空')
      pi.sendUserMessage(message)
    },
  })
  pi.registerProvider('switchboard', {
    apiKey: 'local-placeholder', api: 'switchboard-trial', baseUrl: 'http://unused.invalid',
    models: [{ id: 'trial', name: '试单', reasoning: false, input: ['text'], contextWindow: 128000,
      maxTokens: 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context, { signal } = {}) {
      // Pi 1.11 folds tool declarations into system messages before calling the provider.
      const user = context.messages.at(-1)
      const invalid = context.messages.slice(0, -1).some(m => m.role !== 'system' || m.toolsAdded?.length)
      const parts = user?.content
      const question = typeof parts === 'string' ? parts : parts?.length === 1 && parts[0].type === 'text' && parts[0].text
      if (used || invalid || pi.getActiveTools().length || context.tools?.length ||
          user?.role !== 'user' || typeof question !== 'string') throw Error('只允许一次无工具试单')
      used = true
      return trialStream(model, question, signal)
    },
  })
}

async function execution(pi) {
  const pipe = new Socket({ fd: 5, readable: true, writable: true })
  let pending = ''
  const config = Promise.withResolvers()
  const calls = new Map()
  let stream
  function disconnected() {
    config.reject(Error('Pi 执行桥已断开'))
    pipe.destroy()
  }
  pipe.setEncoding('utf8').on('error', disconnected).on('close', disconnected).on('data', chunk => {
    try {
      const lines = (pending + chunk).split('\n')
      pending = lines.pop()
      for (const line of lines) receive(JSON.parse(line))
    } catch { disconnected() }
  })
  function receive(frame) {
    if (frame.type === 'configure') return config.resolve(frame)
    if (frame.type === 'result' || frame.type === 'update' || frame.type === 'failure') {
      const call = calls.get(frame.id)
      if (!call) throw Error('未知工具调用')
      if (frame.type === 'update') return call.update?.(frame.result)
      if (frame.type === 'failure') return call.reject(Error(frame.error))
      return call.resolve(frame.result)
    }
    if (frame.type !== 'model' || !stream) throw Error('未知执行帧')
    stream.push(frame.event)
    if (frame.event.type === 'done' || frame.event.type === 'error') {
      stream.end()
      stream = undefined
    }
  }
  const { model, systemPrompt, tools, codemode } = await config.promise
  const names = tools.map(tool => tool.name)
  const parents = new Map()
  if (codemode) {
    createCodemodeExtension({ models: false })(pi)
    names.push('codemode')
    pi.on('tool_call', ({ toolCallId, parentToolCallId }) => {
      if (parentToolCallId) parents.set(toolCallId, parentToolCallId)
    })
    pi.on('tool_result', ({ toolCallId }) => { parents.delete(toolCallId) })
  }
  const hostInputs = new Map()
  for (const { rawInput, ...tool } of tools) {
    if (rawInput) hostInputs.set(tool.name, tool.parameters)
    pi.registerTool({
      ...tool,
      parameters: rawInput ? { type: 'object' } : tool.parameters,
      prepareArguments: tool.name === 'edit' ? createEditToolDefinition(process.cwd()).prepareArguments : undefined,
      async execute(id, params, signal, update) {
        signal?.throwIfAborted()
        if (calls.has(id)) throw Error('重复的工具调用')
        const call = Promise.withResolvers()
        calls.set(id, { ...call, update })
        const cancel = () => pipe.write(JSON.stringify({ type: 'cancel', id }) + '\n')
        signal?.addEventListener('abort', cancel, { once: true })
        try {
          pipe.write(JSON.stringify({ type: 'tool', id, name: tool.name, params, parentToolCallId: parents.get(id) }) + '\n')
          return await call.promise
        } finally {
          signal?.removeEventListener('abort', cancel)
          calls.delete(id)
        }
      },
    })
  }
  pi.on('session_start', () => { pi.setActiveTools(names) })
  let summary = false
  pi.on('session_before_compact', () => { summary = true })
  pi.on('session_compact', () => { summary = false })
  pi.on('session_compact_failed', () => { summary = false })
  let armed = false
  pi.on('input', event => {
    if (event.source === 'rpc' && event.text.startsWith('/skill:')) armed = true
  })
  pi.on('before_agent_start', () => {
    // A late steering message must not start a fresh model turn after settlement.
    if (!armed) return disconnected()
    armed = false
    return { systemPrompt }
  })
  pi.registerCommand('sb-append', {
    description: '追加本次会话标记',
    handler(args, ctx) {
      if (!ctx.isIdle()) throw Error('Pi 会话尚未收束')
      const { customType, data } = JSON.parse(args)
      pi.appendEntry(customType, data)
    },
  })
  pi.registerCommand('sb-input', {
    description: '发送本次消息原文',
    handler(args, ctx) {
      const { text, images = [], deliverAs } = JSON.parse(args)
      if (ctx.isIdle() !== !deliverAs) throw Error('Pi 消息已错过本轮')
      if (!deliverAs) armed = true
      pi.sendUserMessage([{ type: 'text', text }, ...images], { expandPromptTemplates: false, deliverAs })
    },
  })
  pi.registerProvider('switchboard', {
    apiKey: 'local-placeholder', api: 'switchboard-execution', baseUrl: 'http://unused.invalid',
    models: [{ ...model, id: 'execution', name: '受管执行' }],
    streamSimple(_, context, { reasoning } = {}) {
      const active = pi.getActiveTools()
      if (stream || active.length !== names.length || active.some(name => !names.includes(name))) throw Error('Pi 派发范围不符')
      if (codemode) {
        // Pi also makes inactive deferred and codemode-only tools callable from scripts.
        const bridge = process.argv[process.argv.indexOf('-e') + 1]
        for (const { name, sourceInfo, exposure } of pi.getAllTools()) {
          if (active.includes(name)) {
            if (sourceInfo.path !== bridge || exposure !== (name === 'codemode' ? 'model-only' : 'direct'))
              throw Error(`Codemode 工具来源不符：${name}`)
          } else if (exposure === 'deferred' || exposure === 'codemode') throw Error(`Codemode 未选定工具：${name}`)
        }
      }
      // Pi validates before execute(). Only the host can invalidate a rejected draft replacement.
      if (hostInputs.size) {
        const declare = tool => hostInputs.has(tool.name) ? { ...tool, parameters: hostInputs.get(tool.name) } : tool
        context = { ...context, tools: context.tools?.map(declare), messages: context.messages.map(message =>
          message.role === 'system' && message.toolsAdded ? { ...message, toolsAdded: message.toolsAdded.map(declare) } : message) }
      }
      stream = createAssistantMessageEventStream()
      pipe.write(JSON.stringify({ type: 'model', context, summary, reasoning }) + '\n')
      return stream
    },
  })
}

function trialStream(model, question, signal) {
  const pipe = new Socket({ fd: 5, readable: true, writable: true })
  const stream = createAssistantMessageEventStream()
  const text = { type: 'text', text: '' }
  const partial = { role: 'assistant', model: model.id, provider: model.provider, api: model.api,
    timestamp: Date.now(), content: [text], stopReason: 'stop', usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    } }
  function finish(reason) {
    if (stream.done) return
    signal?.removeEventListener('abort', cancel)
    if (reason === 'stop') {
      stream.push({ type: 'text_end', contentIndex: 0, content: text.text, partial })
      stream.push({ type: 'done', reason, message: partial })
      pipe.unref()
    } else {
      stream.push({ type: 'error', reason, error: { ...partial, stopReason: reason, errorMessage: '试单流中断' } })
      pipe.destroy()
    }
    stream.end()
  }
  const cancel = () => finish('aborted')
  let pending = ''
  pipe.setEncoding('utf8').on('data', chunk => {
    pending += chunk
    while (!stream.done) {
      const end = pending.indexOf('\n')
      if (end < 0) {
        if (pending.length > 4_194_304) finish('error')
        return
      }
      let event
      try { event = JSON.parse(pending.slice(0, end)) } catch { return finish('error') }
      pending = pending.slice(end + 1)
      if (event?.type === 'done' && event.usage && text.text.trim()) {
        partial.usage = event.usage
        return finish('stop')
      }
      if (event?.type !== 'text_delta' || typeof event.delta !== 'string') return finish('error')
      text.text += event.delta
      stream.push({ type: 'text_delta', contentIndex: 0, delta: event.delta, partial })
    }
  })
  pipe.on('error', () => finish('error')).on('close', () => finish('error'))
  if (signal?.aborted) cancel()
  else {
    signal?.addEventListener('abort', cancel, { once: true })
    stream.push({ type: 'start', partial })
    stream.push({ type: 'text_start', contentIndex: 0, partial })
    pipe.write(JSON.stringify({ type: 'trial', question }) + '\n')
  }
  return stream
}
