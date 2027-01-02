import { dirname, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { DatabaseSync } from 'node:sqlite'
import type { Readable, Writable } from 'node:stream'
import { getSupportedThinkingLevels, isContextOverflow, type Api, type AssistantMessage, type Context,
  type ImageContent, type Model, type ModelThinkingLevel, type ThinkingLevel, type Usage } from '@earendil-works/pi-ai'
import { parseSkillBlock, stripFrontmatter, type AgentToolResult, type AgentToolUpdateCallback,
  type JsonAgentSessionEvent, type RpcCommand, type RpcResponse, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { sessionRuntime, type Network } from './network.ts'
import { outbound, type RequestOwner } from './outbound.ts'
import { outboundSource } from './outbound-source.ts'
import { openPiIsolation } from './pi-isolate.ts'
import type { MailStart } from './mail-standby.ts'
import { isPiLabEndpoint, piLabEnabledFor, piLoopbackNetwork } from './pi-network.ts'
import { methodGapNotice } from './method-catalog.ts'
import type { MethodPackage } from './method-package.ts'
import { methodRead, readExecutionResource } from './pi-method-read.ts'
import { imageType } from './report-image.ts'
import { openBusinessTools } from './business-mcp.ts'

export type PiExecutionTool = Pick<ToolDefinition, 'name' | 'label' | 'description' | 'parameters' | 'outputSchema' |
  'executionMode' | 'promptSnippet' | 'promptGuidelines'> & {
  rawInput?: boolean
  mcp?: boolean
  execute(toolCallId: string, params: any, signal: AbortSignal, onUpdate: AgentToolUpdateCallback<unknown>): Promise<AgentToolResult<unknown>>
}

type ToolCall = { type: 'tool'; id: string; name: string; params: Record<string, unknown>; parentToolCallId?: string }
type ModelCall = { type: 'model'; context: Context; summary: boolean; reasoning?: ThinkingLevel }
type Frame = ToolCall | { type: 'cancel'; id: string } | ModelCall

export const piModelRestriction = 'Pi 执行仅开放本地回环验证，当前模型无法接入'

export type PiExecutionOptions = {
  db: DatabaseSync
  owner: RequestOwner
  signal: AbortSignal
  check(): void
  provider: string
  model: string
  network?: Network
  verifyModel?(target: Model<Api>): void
  missingMethodConfig?(message?: string): Error
  systemPrompt: string
  session?: string
  tools?: readonly PiExecutionTool[]
  codemode?: boolean
  skill?: { name: string; content: string }
  methodPackage?: MethodPackage
  thinkingLevel?: ModelThinkingLevel
  autoCompaction?: boolean
  maxRetries?: number
  context?(messages: Context['messages']): Context['messages']
  onEvent?(event: JsonAgentSessionEvent): void
}
type Delivery = 'steer' | 'followUp'
type OnInput = (snapshot: Reply<'get_entries'>['data'] & { input: Readonly<{ text: string; skill?: string }> }) => void | (() => void)
type Turn = {
  settled: PromiseWithResolvers<void>
  streaming: boolean
  input: Input & { skill?: string }
  onStaleReply?: (message: AssistantMessage, cause: unknown) => void
  onInput?: OnInput
  queued: Record<Delivery, Input[]>
  answer?: AssistantMessage
}
type Input = { text: string; images?: ImageContent[] }
type Reply<T extends RpcCommand['type']> = Extract<RpcResponse, { command: T; success: true }>

// Only LF separates frames. In particular U+2028 is valid inside user text.
function observe<T>(input: Readable, frame: (value: T) => void, fail: (error: unknown) => void) {
  let pending = ''
  const lost = () => fail(Error('Pi 执行通道已关闭'))
  input.on('error', fail).once('end', lost).once('close', lost)
  input.setEncoding('utf8').on('data', chunk => {
    try {
      const lines = (pending + chunk).split('\n')
      pending = lines.pop()!
      if (pending.length > 64 * 1024 * 1024) throw Error('Pi 执行帧过长')
      for (const line of lines) frame(JSON.parse(line))
    } catch (error) { fail(error) }
  })
}

function write(pipe: Writable, value: unknown) {
  const line = JSON.stringify(value) + '\n'
  return new Promise<void>((resolve, reject) => pipe.write(line, e => e ? reject(e) : resolve()))
}

export async function openPiExecution(options: PiExecutionOptions, start?: MailStart & { verifyWriter(): void }) {
  const { db, provider, systemPrompt, check, session, context: project, onEvent, maxRetries, model: modelId, verifyModel } = options
  const owner = { ...options.owner }
  const skill = options.skill && { ...options.skill }
  const { methodPackage, thinkingLevel, autoCompaction = true } = options
  const selected = methodPackage ?? skill
  const stop = new AbortController()
  const signal = AbortSignal.any([options.signal, stop.signal])
  signal.throwIfAborted()
  check()
  if (!piLabEnabledFor(provider, modelId)) throw Error(piModelRestriction)
  if (owner.kind !== 'mail' && owner.kind !== 'run') throw Error('Pi 执行未绑定工作或私聊')
  const names = new Set(options.tools?.map(tool => tool.name))
  const codemode = options.codemode === true
  if (names.has('codemode')) throw Error('Codemode 必须使用 Pi 原生工具')
  if (names.size !== (options.tools?.length ?? 0)) throw Error('Pi 工具名称重复')
  const network = piLoopbackNetwork(options.network)
  if (!network) throw Error('Pi 执行尚未验证非回环代理')
  const runtime = await sessionRuntime(network, db, owner, signal)
  let commands: Awaited<ReturnType<typeof openBusinessTools>> | undefined
  try {
    const model = runtime.getModel(provider, modelId)
    if (model === undefined) {
      if (options.missingMethodConfig && runtime.getError() === undefined) throw options.missingMethodConfig(piModelRestriction)
      throw Error(piModelRestriction)
    }
    if (!isPiLabEndpoint(model)) throw Error(piModelRestriction)
    verifyModel?.(model)
    const levels = getSupportedThinkingLevels(model)
    if (thinkingLevel !== undefined && !levels.includes(thinkingLevel))
      throw Error(`模型 ${modelId} 不支持思考级别 ${thinkingLevel}`)
    const auth = await runtime.getAuth(model, { signal })
    if (auth?.auth.baseUrl && auth.auth.baseUrl !== model.baseUrl) throw Error('回环模型不可用')
    if (!auth?.auth.apiKey) throw options.missingMethodConfig?.() ?? Error('回环模型不可用')
    const target = model
    const source = outboundSource(target.baseUrl)
    const connected = commands = await openBusinessTools(options.tools ?? [], signal)
    const tools = new Map(connected.tools.map(tool => [tool.name, { ...tool }]))
    const box = start?.claim ? await start.claim.bind(options, signal, start.verifyWriter)
      : await openPiIsolation(signal, { kind: 'execution', session, skill, codemode, methodPackage })
    const method = box.method && Object.freeze(box.method)
    const fail = (error: unknown) => stop.abort(error)
    const pending = new Map<string, PromiseWithResolvers<RpcResponse>>()
    const calls = new Map<string, AbortController>()
    const invoked = new Set<string>()
    const jobs = new Set<Promise<void>>()
    let turn: Turn | undefined
    let compacting = false
    let compactionError: string | undefined
    let inFlightUsage: Usage | undefined
    function failedUsage() {
      return signal.aborted && inFlightUsage ? structuredClone(inFlightUsage) : undefined
    }
    function current() {
      signal.throwIfAborted()
      check()
    }
    signal.addEventListener('abort', () => {
      for (const waiting of pending.values()) waiting.reject(signal.reason)
      pending.clear()
      turn?.settled.reject(signal.reason)
    }, { once: true })
    box.exited.then(() => fail(Error('Pi 执行提前退出')), fail)
    async function rpc<T extends RpcCommand['type']>(command: RpcCommand & { type: T }) {
      current()
      const id = crypto.randomUUID()
      const waiting = Promise.withResolvers<RpcResponse>()
      pending.set(id, waiting)
      void write(box.input, { ...command, id }).catch(fail)
      const response = await waiting.promise
      current()
      if (!response.success || response.command !== command.type) throw Error(`Pi 未完成 ${command.type}`)
      return response as Reply<T>
    }
    observe(box.output, (event: JsonAgentSessionEvent | RpcResponse | { type: 'extension_error' }) => {
      if (signal.aborted) return
      if (event.type === 'response') {
        if (!event.id || !pending.has(event.id)) throw Error('Pi 未知命令回执')
        pending.get(event.id)!.resolve(event)
        pending.delete(event.id)
        return
      }
      if (event.type === 'extension_error') throw Error('Pi 受管扩展执行失败')
      if (event.type === 'compaction_end' && event.errorMessage && event.reason !== 'manual') {
        compactionError = event.errorMessage
        void rpc({ type: 'set_auto_compaction', enabled: false }).catch(fail)
      }
      if (turn && event.type === 'agent_start') turn.streaming = true
      if (event.type === 'agent_settled') {
        if (!turn || event.aborted !== false || calls.size || turn.queued.steer.length || turn.queued.followUp.length)
          throw Error('Pi 会话未正常收束')
        turn.streaming = false
        turn.settled.resolve()
      }
      onEvent?.(event)
    }, fail)
    function verifyInput(context: Context, turn: Turn) {
      const users = context.messages.slice(context.messages.findLastIndex(m => m.role === 'assistant') + 1)
        .filter(m => m.role === 'user')
      if (!turn.answer && users.length !== 1) throw Error('Pi 首条输入不符')
      for (const user of users) {
        const expected = !turn.answer ? turn.input : turn.queued.steer.shift() ?? turn.queued.followUp.shift()
        if (!expected) throw Error('Pi 未登记的追加消息')
        let text = expected.text
        if (!turn.answer && turn.input.skill && selected) {
          const part = user.content[0]
          const block = typeof part !== 'string' && part?.type === 'text' && parseSkillBlock(part.text)
          const markdown = 'content' in selected ? selected.content : readExecutionResource(selected, selected.entry).toString()
          if (!block || block.name !== selected.name || (method ? block.location !== method.entry :
              !block.location.endsWith(join('/skills', selected.name, 'SKILL.md'))) ||
              block.content !== `References are relative to ${dirname(block.location)}.\n\n${stripFrontmatter(markdown).trim()}` ||
              (block.userMessage ?? '') !== text.trim())
            throw Error('Pi 未展开选定的方法修订')
          text = part.text
        }
        if (!isDeepStrictEqual(user.content, [{ type: 'text', text }, ...expected.images ?? []]))
          throw Error('Pi 待发送内容或附件不符')
      }
      return users[0]
    }
    async function relay({ context, summary, reasoning }: ModelCall) {
      current()
      const level = reasoning ?? 'off'
      if (!levels.includes(level) || (!summary && thinkingLevel !== undefined && level !== thinkingLevel))
        throw Error('Pi 模型请求的思考级别不符')
      const active = turn
      let confirmReceipt: ReturnType<OnInput> = undefined
      if (!active && !(summary && compacting)) throw Error('Pi 未绑定本轮派发')
      if (active && !summary) {
        // Project fresh host facts only into this request, never into the private branch or its summary.
        if (project) context.messages = project(context.messages)
        const user = verifyInput(context, active)
        if (!active.answer && active.onInput) {
          const snapshot = await entries()
          const last = snapshot.entries.at(-1)
          if (last?.id !== snapshot.leafId || last?.type !== 'message' || last.message.role !== 'user' ||
              !isDeepStrictEqual(last.message.content, user.content)) throw Error('Pi 原生输入与待发送内容不符')
          const { text, skill } = active.input
          current()
          confirmReceipt = active.onInput({ ...snapshot, input: Object.freeze(skill ? { text, skill } : { text }) })
        }
        current()
      }
      const ledger = outbound(db)
      const attempts = ledger.history(owner).length
      function completedStatus() {
        const history = ledger.history(owner).slice(attempts)
        const last = history.at(-1)
        if (last && history.every(attempt => attempt.requestId === last.requestId &&
          attempt.state === 'finished' && attempt.source === source)) return last.status
      }
      inFlightUsage = undefined
      const stream = runtime.streamSimple(target, context, { signal, maxRetries, reasoning,
        onPayload(payload) {
          if (summary || thinkingLevel === undefined) return
          const effort = target.thinkingLevelMap?.[thinkingLevel] ?? reasoning
          if ((payload as { reasoning_effort?: string }).reasoning_effort !== effort) {
            const error = Error(`模型 ${modelId} 的传输不支持思考级别 ${thinkingLevel}`)
            fail(error)
            throw error
          }
        },
      })
      for await (const event of stream) {
        signal.throwIfAborted()
        if (event.type === 'done') {
          inFlightUsage = undefined
          const result = await stream.result()
          if (result.stopReason !== event.reason || completedStatus() !== 200)
            throw Error('Pi 模型请求缺少受管出口回执')
          // The model saw the dispatched version even if it changed while the request was in flight.
          if (event.reason === 'stop' || event.reason === 'toolUse') confirmReceipt?.()
          try { current() } catch (error) {
            if (!signal.aborted && owner.kind === 'run' && active?.onStaleReply && !summary &&
                (event.reason === 'stop' || event.reason === 'toolUse') && !active.queued.steer.length && !active.queued.followUp.length) {
              active.onStaleReply(event.message, error)
            }
            throw error
          }
          if (active && !summary) active.answer = event.message
        } else {
          // Pi reports cumulative usage, sometimes only on the error that never reaches RPC.
          const usage = event.type === 'error' ? event.error.usage : event.partial.usage
          if (usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0 || usage.cost.totalFromProvider)
            inFlightUsage = usage
          if (event.type === 'error') {
            const result = await stream.result()
            const status = completedStatus()
            // Only a completed HTTP rejection can reach Pi's compaction recovery. EOF is still fatal.
            if (event.reason === 'error' && status && status >= 400 && (summary || isContextOverflow(result))) {
              if (result.stopReason !== event.reason) throw Error('Pi 模型请求缺少受管出口回执')
              current()
              if (active && !summary) active.answer = result
            } else {
              if (status === 429) throw Error('请求受限（429）。请查看本次用量统计。')
              if (status && status >= 400 && status < 600) throw Error(`模型请求失败（HTTP ${status}）。`)
              throw Error('Pi 回环模型流中断')
            }
          }
        }
        await write(box.bridge, { type: 'model', event })
        if (event.type === 'done' || event.type === 'error') return
      }
      throw Error('Pi 模型缺少终态')
    }
    async function execute({ name, params, id, parentToolCallId }: ToolCall) {
      current()
      const tool = tools.get(name)
      const content = turn?.answer?.stopReason === 'toolUse' ? turn.answer.content : undefined
      const requested = parentToolCallId === undefined
        ? content?.some(p => p.type === 'toolCall' && p.name === name && p.id === id)
        : codemode && content?.some(p => p.type === 'toolCall' && p.name === 'codemode' && p.id === parentToolCallId)
          && !content.some(p => p.type === 'toolCall' && p.id === id)
      if (!requested || !tool || invoked.has(id)) throw Error('Pi 工具调用不属于本次派发')
      invoked.add(id)
      const cancel = new AbortController()
      calls.set(id, cancel)
      const child = AbortSignal.any([signal, cancel.signal])
      const update: AgentToolUpdateCallback<unknown> = result => {
        if (!child.aborted && calls.has(id)) void write(box.bridge, { type: 'update', id, result }).catch(fail)
      }
      let response
      try {
        const result = await tool.execute(id, params, child, update)
        response = { type: 'result', id, result }
      } catch (error) {
        response = { type: 'failure', id, error: error instanceof Error ? error.message : '工具执行失败' }
      } finally { calls.delete(id) }
      current()
      child.throwIfAborted()
      await write(box.bridge, response)
    }
    observe(box.bridge, (frame: Frame) => {
      if (frame.type === 'cancel') return calls.get(frame.id)?.abort()
      if (frame.type !== 'model' && frame.type !== 'tool') throw Error('Pi 执行桥协议不符')
      const job = (frame.type === 'model' ? relay(frame) : execute(frame)).catch(fail)
      jobs.add(job)
      void job.then(() => jobs.delete(job))
    }, fail)
    const entries = async () => (await rpc({ type: 'get_entries' })).data
    const stats = async () => (await rpc({ type: 'get_session_stats' })).data
    async function compact() {
      if (turn || compacting) throw Error('Pi 会话尚未收束')
      compacting = true
      try {
        const { data } = await rpc({ type: 'compact' })
        const last = (await entries()).entries.at(-1)
        if (last?.type !== 'compaction' || data.summary !== last.summary) throw Error('Pi 压缩回执不符')
      } catch (error) {
        if (!signal.aborted) await rpc({ type: 'set_auto_compaction', enabled: false })
        throw error
      } finally { compacting = false }
    }
    async function append(customType: string, data: unknown) {
      if (turn || compacting) throw Error('Pi 会话尚未收束')
      const message = '/sb-append ' + JSON.stringify({ customType, data })
      const response = await rpc({ type: 'prompt', message })
      const snapshot = await entries()
      const last = snapshot.entries.at(-1)
      if (response.data.disposition !== 'handled' || last?.type !== 'custom' || last.id !== snapshot.leafId ||
          last.customType !== customType || !isDeepStrictEqual(last.data, data)) throw Error('Pi 会话标记未写入')
      return last.id
    }
    async function idle() {
      const { data } = await rpc({ type: 'get_state' })
      if (data.model?.id !== 'execution' || data.model.provider !== 'switchboard' || !data.sessionFile ||
          data.isStreaming || data.isCompacting || data.pendingMessageCount) throw Error('Pi 执行会话状态不符')
      return data
    }
    function checkImages({ images }: Input) {
      for (const { data, mimeType } of images ?? []) {
        const bytes = Buffer.from(data, 'base64')
        if (!target.input.includes('image') || imageType(bytes) !== mimeType || bytes.toString('base64') !== data)
          throw Error('Pi 无法接收本条图片，请核对模型与附件格式')
      }
    }
    async function send(input: Input, deliverAs: Delivery) {
      current()
      checkImages(input)
      if (!turn?.streaming) throw Error('当前无法追加消息')
      turn.queued[deliverAs].push(input)
      const response = await rpc({ type: 'prompt', message: '/sb-input ' + JSON.stringify({ ...input, deliverAs }) })
      if (response.data.disposition !== 'handled') throw Error('Pi 未接收追加消息')
    }
    async function prompt(input: Input & { skill?: string }, onInput?: OnInput, onStaleReply?: Turn['onStaleReply']) {
      current()
      checkImages(input)
      if (input.skill !== undefined && (!selected || input.skill !== selected.name)) throw Error('本次未装载指定的方法')
      if (turn || compacting) throw Error('Pi 正在处理上一条消息')
      const active: Turn = { settled: Promise.withResolvers<void>(), input: structuredClone(input), onInput, onStaleReply,
        streaming: false, queued: { steer: [], followUp: [] } }
      turn = active
      try {
        const command = input.skill ? { message: `/skill:${input.skill} ${input.text}`, images: input.images }
          : { message: '/sb-input ' + JSON.stringify({ text: input.text, images: input.images }) }
        const [response] = await Promise.all([rpc({ type: 'prompt', ...command }), active.settled.promise])
        if (active.answer?.stopReason === 'error') {
          const cause = compactionError ? `压缩失败：${compactionError}。` : ''
          throw Error(cause + (active.answer.errorMessage ?? 'Pi 模型请求失败'))
        }
        if (response.data.disposition !== (input.skill ? 'started' : 'handled') || active.answer?.stopReason !== 'stop')
          throw Error('Pi 未取得完整回答')
        await idle()
        const last = (await entries()).entries.findLast(e => e.type === 'message')
        if (last?.type !== 'message' || last.message.role !== 'assistant' || last.message.stopReason !== 'stop' ||
            !isDeepStrictEqual(last.message.content, active.answer.content)) throw Error('Pi 原生回答与模型回执不符')
        return last.message
      } catch (error) {
        fail(error)
        throw error
      } finally { turn = undefined }
    }
    try {
      if (methodPackage && method) tools.set('read', methodRead(methodPackage, method.root, tools.get('read')))
      const { input, contextWindow, maxTokens, reasoning, thinkingLevelMap, cost } = model
      const declarations = [...tools.values()].map(({ name, label, description, parameters, outputSchema, executionMode,
        promptSnippet, promptGuidelines, rawInput }) => ({ name, label, description, parameters, outputSchema, executionMode,
        promptSnippet, promptGuidelines, rawInput }))
      const methodLocation = methodPackage?.kind === 'directory' && method
        ? `\n\n本轮只读方法入口（修订 ${methodPackage.revision}）：${method.entry}\n读取配套资料以此位置为准，历史路径已失效。` : ''
      const gaps = methodPackage ? methodGapNotice(methodPackage) : ''
      if (start?.claim) {
        current()
        start.verifyWriter()
        start.claim.configure()
      }
      await write(box.bridge, { type: 'configure', systemPrompt: systemPrompt + methodLocation + gaps, tools: declarations, codemode,
        model: { input, contextWindow, maxTokens, reasoning, thinkingLevelMap, cost } })
      start?.configured()
      if (thinkingLevel !== undefined) await rpc({ type: 'set_thinking_level', level: thinkingLevel })
      if (!autoCompaction) await rpc({ type: 'set_auto_compaction', enabled: false })
      const state = await idle()
      if (thinkingLevel !== undefined && state.thinkingLevel !== thinkingLevel) throw Error('Pi 思考级别设置未生效')
      if (state.autoCompactionEnabled !== autoCompaction) throw Error('Pi 自动压缩设置未生效')
      if (methodPackage) {
        const { data } = await rpc({ type: 'get_commands' })
        const skills = data.commands.filter(c => c.source === 'skill')
        if (!method || !isAbsolute(method.root) || method.entry !== join(method.root, methodPackage.entry) ||
            skills.length !== 1 || skills[0].name !== `skill:${methodPackage.name}` || skills[0].sourceInfo.path !== method.entry)
          throw Error('Pi 未发现选定的方法入口')
      }
      if (session !== undefined) {
        const [header, ...branch] = session.trimEnd().split('\n').map(line => JSON.parse(line))
        const snapshot = await entries()
        if (start?.claim && snapshot.entries.some(e => e.type !== 'model_change' && e.type !== 'thinking_level_change'))
          throw Error('Pi 备用会话含有历史记录')
        if (header.id !== state.sessionId || !isDeepStrictEqual(snapshot.entries.slice(0, branch.length), branch) ||
            snapshot.entries.some((e, i, all) => e.parentId !== (all[i - 1]?.id ?? null)) ||
            snapshot.leafId !== (snapshot.entries.at(-1)?.id ?? null)) throw Error('Pi 未接续选定的原生分支')
      }
      let closing: Promise<void> | undefined
      function close() {
        stop.abort()
        return closing ??= Promise.all([box.close(), runtime.dispose(), connected.close(), ...jobs]).then(() => {})
      }
      return { method, prompt, send, entries, append, stats, compact, failedUsage, close }
    } catch (error) {
      fail(error)
      await box.close()
      throw error
    }
  } catch (error) {
    await Promise.all([runtime.dispose(), commands?.close()])
    throw error
  }
}
