import type { DatabaseSync } from 'node:sqlite'
import { clampThinkingLevel } from '@earendil-works/pi-ai/compat'
import type { Agent } from './model.ts'
import { networkConfig, sessionPreferences } from './capabilities.ts'
import { piLoopbackNetwork } from './pi-network.ts'
import { performer } from './profiles.ts'
import { TrialBlocked } from './management.ts'
import { sessionRuntime } from './network.ts'
import { outbound } from './outbound.ts'
import { outboundSource } from './outbound-source.ts'
import { openPiIsolation } from './pi-isolate.ts'
import { trialRpc } from './pi-rpc.ts'
import { trackTrialUsage } from './usage.ts'

async function openTrial(signal: AbortSignal) {
  try { return await openPiIsolation(signal) }
  catch (cause) {
    signal.throwIfAborted()
    throw new TrialBlocked(`Pi 隔离不可用：${process.platform} 沙盒或只读运行时未就绪`, { cause })
  }
}

export async function runTrial(db: DatabaseSync, dir: string, agent: Agent, question: string, caller: AbortSignal,
    onDispatch?: (id: string) => void) {
  caller.throwIfAborted()
  const target = performer(db, agent)
  // P10 is limited to the isolated local workbench until caller binding and recovery are verified.
  if (process.env.SWITCHBOARD_LAB !== '1' || target.provider !== 'lab')
    throw new TrialBlocked('Pi 隔离试单仅开放本地回环验证')
  const config = piLoopbackNetwork(networkConfig(dir))
  if (!config) throw new TrialBlocked('Pi 隔离试单尚未验证非回环代理')
  const owner = { kind: 'trial', id: crypto.randomUUID() } as const
  const { settingsManager, instructions } = sessionPreferences(dir, target.choice?.options, true)
  const systemPrompt = [`你是 ${target.name}。职责：${target.role}`,
    '这是一次无工具的模拟接单验证，只用中文回答拟采取的行动及拟稿。不能声称已进行外部操作。', instructions].filter(Boolean).join('\n\n')
  let usage: ReturnType<typeof trackTrialUsage> | undefined
  const request = async function* (signal: AbortSignal) {
    const runtime = await sessionRuntime(config, db, owner, signal)
    try {
      signal.throwIfAborted()
      const model = runtime.getModel(target.provider, target.model)
      if (!model) throw new TrialBlocked('目标模型不可用')
      if (model.api !== 'openai-completions' || !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(model.baseUrl))
        throw new TrialBlocked('Pi 隔离试单仅开放本地回环验证')
      const auth = await runtime.getAuth(model, { signal }).catch(() => undefined)
      signal.throwIfAborted()
      if (!auth?.auth.apiKey || auth.auth.baseUrl && auth.auth.baseUrl !== model.baseUrl)
        throw new TrialBlocked('试单模型凭据不可用')
      if (!db.prepare('SELECT 1 FROM active_agents WHERE id=?').get(agent.id)) throw Error('试单成员已停用')
      const retry = settingsManager.getRetrySettings()
      const thinking = clampThinkingLevel(model, settingsManager.getDefaultThinkingLevel() ?? 'medium')
      usage = trackTrialUsage(db, owner.id)
      onDispatch?.(owner.id)
      const events = runtime.streamSimple(model, { systemPrompt, messages: [{ role: 'user', content: question, timestamp: Date.now() }] },
        { signal, reasoning: thinking === 'off' ? undefined : thinking, maxRetries: retry.enabled ? retry.maxRetries : 0 })
      for await (const event of events) {
        const message = event.type === 'done' ? event.message : event.type === 'error' ? event.error : event.partial
        usage.observe(message.usage)
        if (event.type === 'done') {
          const attempt = outbound(db).history(owner).at(-1)
          if (attempt?.state !== 'finished' || attempt.source !== outboundSource(model.baseUrl) || attempt.status !== 200)
            throw Error('试单模型请求缺少受管出口回执')
        }
        yield event
      }
    } finally { await runtime.dispose() }
  }
  let answered = false
  try {
    const answer = await trialRpc(openTrial, question, caller, request)
    answered = true
    return answer
  } finally { usage?.close(answered) }
}
