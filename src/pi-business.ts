import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Api, Model } from '@earendil-works/pi-ai'
import { defineTool, ModelRuntime, parseFrontmatter, VERSION } from '@earendil-works/pi-coding-agent'
import { validateMcpServerConfig } from '@earendil-works/pi-mcp'
import { Type } from 'typebox'
import { capabilitySummary, extensionCatalog, networkConfig, sessionPreferences, type Skill } from './capabilities.ts'
import type { Options } from './choices.ts'
import { extensionHost } from './extension-host.ts'
import { observePiExecution } from './live.ts'
import type { MailStandby } from './mail-standby.ts'
import { restoreMethod, type MethodChoice } from './method-catalog.ts'
import type { sessionHandoff, SessionPin } from './native-session.ts'
import { openPiExecution, piModelRestriction, type PiExecutionOptions, type PiExecutionTool } from './pi-execution.ts'
import { outboundSource } from './outbound-source.ts'
import { isPiLabEndpoint, piLabEnabledFor, piLoopbackNetwork } from './pi-network.ts'
import { piTools } from './pi-tools.ts'
import { fingerprint, type ActionJournal } from './run-actions.ts'

export type PiExecution = Awaited<ReturnType<typeof openPiExecution>>
type BusinessOptions = Omit<PiExecutionOptions, 'owner' | 'session' | 'tools' | 'skill' | 'thinkingLevel' |
  'autoCompaction' | 'maxRetries' | 'verifyModel' | 'missingMethodConfig' | 'codemode' | 'methodPackage' | 'network'> & {
  owner: { kind: 'run'; id: string } | { kind: 'mail'; id: number }
  dir: string
  cwd: string
  scope: Parameters<typeof extensionHost>[3]
  options?: Options
  methodChoice?: MethodChoice
  method?: { kind: 'single-file'; name: string; source: '工作台' | '文件'; revision: string }
  consultationRunId?: string
  standby?: MailStandby
  plugins?: boolean
  journal?: ActionJournal
  interactive?: boolean
  structured?: boolean
}
type Compact = ReturnType<typeof observePiExecution>['compact']

// Pin the shipped bridge, sandbox policy and tool adapters, not a temporary box path.
const adapters = ['pi-keeper.ts', 'pi-launch.ts', 'pi-bridge.mjs', 'pi-execution.ts', 'pi-tools.ts', 'mcp.ts',
  'mcp-tool-transport.ts', 'business-mcp.ts', 'artifacts/tool-schema.ts', 'agent-messages.ts',
  'extension-keeper.ts', 'extension-worker.mjs'].map(file =>
  createHash('sha256').update(readFileSync(new URL(file, import.meta.url))).digest('hex'))

const hostSkill = readFileSync(new URL('skills/switchboard-host/SKILL.md', import.meta.url), 'utf8')
const hostSkillRevision = fingerprint(hostSkill)
const { frontmatter: { name: hostSkillName, description: hostSkillDescription }, body: hostSkillBody } =
  parseFrontmatter<{ name: string; description: string }>(hostSkill)
const hostSkillTool = defineTool({
  name: 'load_skill', label: '读取宿主配套说明', description: hostSkillDescription,
  parameters: Type.Object({ name: Type.Literal(hostSkillName) }, { additionalProperties: false }),
  async execute() {
    return { content: [{ type: 'text', text: hostSkillBody }], details: undefined }
  },
})
const hostSkillActions = ['dispatch_team', 'consult', 'request_review', 'submit_delivery', 'complete_task']

function serviceIdentities(dir: string, options?: Options) {
  const file = join(dir, 'mcp.json')
  if (!existsSync(file)) return []
  const servers = JSON.parse(readFileSync(file, 'utf8')).mcpServers ?? {}
  return Object.entries(servers).flatMap(([name, raw]) => {
    const entry = validateMcpServerConfig(name, raw)
    if (entry.kind !== 'http' || entry.config.enabled === false || options?.flags?.['services:' + name] === false) return []
    const { url, readOnly, protocol } = entry.config
    return [{ name, origin: outboundSource(url), readOnly, protocol }]
  })
}

function modelIdentity(target: Model<Api>) {
  const { id, provider, input, inputLimits, contextWindow, maxTokens, reasoning, thinkingLevelMap, api, baseUrl } = target
  return { model: { id, input, inputLimits, contextWindow }, provider, maxTokens, reasoning, thinkingLevelMap, api, baseUrl }
}

async function selectedModel(provider: string, id: string, signal: AbortSignal, checkConfig: boolean) {
  if (!piLabEnabledFor(provider, id)) throw Error(piModelRestriction)
  const runtime = await ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false, signal })
  try {
    const target = runtime.getModel(provider, id)
    if (!target || !isPiLabEndpoint(target)) throw Error('未核实 Pi 本地回环模型来源')
    // Only check local metadata before claiming a writer. Resolving auth can run commands or refresh tokens.
    const configured = !checkConfig || runtime.getProviderAuthStatus(target.provider).configured ||
      (await runtime.listCredentials({ signal })).some(entry => entry.providerId === target.provider)
    return { target: modelIdentity(target), configured }
  } finally { await runtime.dispose() }
}

function selectedMethod({ dir, options, method }: BusinessOptions) {
  if (!method) return
  const path = join(dir, 'capabilities.json')
  const skills: Skill[] = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).skills ?? [] : []
  const active = skills.filter(s => s.enabled && options?.flags?.['skills:' + parseFrontmatter(s.markdown).frontmatter.name] !== false)
  const skill = active[0]
  if (method.kind !== 'single-file' || !['工作台', '文件'].includes(method.source) || active.length !== 1 ||
      skill.source !== method.source || parseFrontmatter(skill.markdown).frontmatter.name !== method.name ||
      createHash('sha256').update(skill.markdown).digest('hex') !== method.revision) {
    throw Error('未核实自包含单文件方法的来源或修订')
  }
  return { name: method.name, content: skill.markdown }
}

function consultationScope({ db, owner, scope, consultationRunId, cwd, dir }: BusinessOptions) {
  if (owner.kind !== 'mail' || scope.kind !== 'task' || !consultationRunId) return
  // The task may have acquired a project since the sender asked the question.
  return db.prepare(`SELECT r.access FROM mail m JOIN runs r ON r.id=m.runId AND r.taskId=m.taskId AND r.agentId=m.fromId
    WHERE m.id=? AND m.taskId=? AND r.id=? AND r.parentRunId IS NULL
      AND ((r.access IS NULL AND r.cwd IS NULL AND ?=?) OR (r.access='develop' AND r.cwd=?))`)
    .get(owner.id, scope.id, consultationRunId, cwd, dir, cwd)
}

function pluginScope({ db, owner, scope, structured }: BusinessOptions) {
  if (structured) return false
  if (owner.kind === 'run') return scope.kind === 'task' &&
    db.prepare('SELECT 1 FROM runs WHERE id=? AND taskId=?').get(owner.id, scope.id)
  return scope.kind === 'mail' && db.prepare(`WITH RECURSIVE topic(id,replyTo,agentId) AS (
    SELECT id,replyTo,agentId FROM mail WHERE id=? AND taskId IS NULL AND runId IS NULL AND fromId IS NULL
    UNION ALL SELECT m.id,m.replyTo,m.agentId FROM mail m JOIN topic t ON m.id=t.replyTo AND m.id<t.id
      AND m.agentId=t.agentId WHERE m.taskId IS NULL AND m.runId IS NULL AND m.fromId IS NULL
  ) SELECT 1 FROM topic WHERE id=? AND replyTo IS NULL`).get(owner.id, scope.id)
}

export async function preparePiBusiness(input: BusinessOptions) {
  const { db, dir, owner, provider, model, options, scope, plugins = false, interactive, structured } = input
  const stop = new AbortController()
  const signal = AbortSignal.any([input.signal, stop.signal])
  function check() {
    signal.throwIfAborted()
    input.check()
  }
  check()
  const dispatch = db.prepare(owner.kind === 'run'
    ? `SELECT provider,model,access FROM runs WHERE id=? AND status='running'`
    : `SELECT provider,model FROM mail WHERE id=? AND status='running'`).get(owner.id)
  if (dispatch?.provider !== provider || dispatch.model !== model) throw Error('本次派发模型与选定来源不符')
  if (plugins && !pluginScope(input)) throw Error('未核实本次派发的插件范围')
  const { target, configured } = await selectedModel(provider, model, signal, owner.kind === 'run' && !!input.methodChoice)
  check()
  const network = piLoopbackNetwork(networkConfig(dir))
  if (!network) throw Error('Pi 执行尚未验证非回环代理')
  const prefs = sessionPreferences(dir, options)
  if (plugins && prefs.hasExtensions && owner.kind === 'run' && !input.journal) throw Error('缺少工作插件动作日志')
  const settings = prefs.settingsManager
  const skill = selectedMethod(input)
  const explicitMethod = skill || input.methodChoice
  if (!explicitMethod && prefs.tools.length && input.plugins === undefined) throw Error('未声明普通工具范围，未核实完整方法包，不能调用')
  const capabilities = capabilitySummary(dir)
  const disabled = new Set(capabilities.tools.filter(t => !t.enabled || options?.flags?.['tools:' + t.name] === false).map(t => t.name))
  const ordinary = plugins && !structured && interactive !== false && dispatch.access !== 'inspect'
  const consultation = consultationScope(input)
  const scriptScope = input.consultationRunId ? consultation : ordinary
  if (!scriptScope || structured || dispatch.access === 'inspect') disabled.add('codemode')
  if (owner.kind === 'mail' && (structured || consultation?.access !== 'develop')) disabled.add('image_gen')
  if (options?.flags?.['tools:load_skill'] === false) disabled.add('load_skill')
  const enabled = (name: string) => !disabled.has(name) && !(name === 'check_artifact_view' && disabled.has('read'))
  if (input.methodChoice && (skill || owner.kind !== 'run')) throw Error('本次工作只能选择一个方法入口')
  if (input.methodChoice && !enabled('read')) throw Error(`方法 ${input.methodChoice.name} 需要 read，本次执行已关闭`)
  if (input.methodChoice && options?.flags?.['skills:' + input.methodChoice.name] === false)
    throw Error(`方法 ${input.methodChoice.name} 已在本次执行中关闭`)
  const methodPackage = input.methodChoice && restoreMethod(dir, input.methodChoice)
  if (!configured) throw Error('回环模型不可用')
  const companion = !!methodPackage && enabled('load_skill')
  if (!companion && (!ordinary || explicitMethod || !prefs.tools.length)) disabled.add('load_skill')
  const codemode = enabled('codemode')
  const skillTools = enabled('load_skill') ? piTools(companion ? [hostSkillTool] : prefs.tools, { journal: input.journal }) : []
  const skillRevision = companion ? hostSkillRevision : skillTools.length ? prefs.skillRevision : undefined
  const environment = fingerprint([process.platform, process.arch, process.version, VERSION, adapters, target,
    capabilities.tools, capabilities.services, serviceIdentities(dir, options), options?.flags,
    prefs.instructions, settings.getRetryEnabled(), !!structured, codemode, plugins,
    plugins && extensionCatalog(dir), ...(skillRevision ? [skillRevision] : [])])
  const pin: SessionPin = Object.freeze({ environment, method: methodPackage?.revision ?? (skill ? fingerprint(input.method) : 'none') })
  const systemPrompt = [input.systemPrompt, prefs.instructions].filter(Boolean).join('\n\n')
  const start = owner.kind === 'mail' && scope.kind === 'mail' && scope.id === owner.id && ordinary && codemode &&
    !explicitMethod && !prefs.tools.length && !prefs.hasExtensions && input.cwd === dir
    ? input.standby?.begin(db, dir, owner.id, signal) : undefined
  let done: Promise<void> | undefined
  async function close() {
    stop.abort(Error('本次执行已结束'))
    await done
    await start?.close()
  }
  async function run<T>(opened: ReturnType<typeof sessionHandoff>, tools: readonly PiExecutionTool[],
    perform: (execution: PiExecution, compact: Compact) => Promise<T>) {
    if (done || stop.signal.aborted) throw Error('本次执行已结束')
    const finished = Promise.withResolvers<void>()
    done = finished.promise
    try { return await dispatchOnce(opened, tools, perform) } finally { finished.resolve() }
  }
  async function dispatchOnce<T>(opened: ReturnType<typeof sessionHandoff>, tools: readonly PiExecutionTool[],
    perform: (execution: PiExecution, compact: Compact) => Promise<T>) {
    check()
    const claim = db.prepare(`SELECT 1 FROM session_handoffs WHERE kind=? AND owner=? AND sessionId=? AND receipt IS NULL`)
      .get(owner.kind, String(owner.id), opened.manager.getSessionId())
    if (!claim || opened.manager.getCwd() !== input.cwd) throw Error('本次派发与会话不符')
    if (capabilities.revision !== capabilitySummary(dir).revision) throw Error('Pi 工具或能力配置已变更')
    const selected = [...tools, ...skillTools].filter(t => enabled(t.name))
    const names = new Set<string>()
    for (const { name } of selected) {
      if (names.has(name)) throw Error(`Pi 工具重名：${name}`)
      names.add(name)
    }
    const hostNote = companion ? [
      `分工、复核或交付需要宿主说明时，用 load_skill({"name":"${hostSkillName}"}) 按需读取。不替换所选方法。`,
      `本轮已声明的配套操作：${hostSkillActions.filter(name => names.has(name)).join('、') || '无'}。`,
      names.has('dispatch_team') ? '如果方法要求用 Task 或 Agent 工具安排真实独立工作者，本轮使用 dispatch_team；这是委派，不是建档或个人计划。' : '',
      '缺少所需能力时说明缺口。只报告实际执行过的步骤。',
    ].join('\n') : ''
    const lease = opened.handoff(check)
    const extensions = plugins ? await extensionHost(db, dir, { provider, model, options }, scope)
      .openTools(signal, [...names], { owner, check, interactive: interactive !== false }) : undefined
    const live = observePiExecution(db, owner.kind, owner.id, signal, interactive, structured)
    let execution: PiExecution | undefined
    let value: T
    try {
      try {
        const pluginTools = piTools([], { plugins: extensions?.tools, journal: input.journal })
        execution = await openPiExecution({ db, owner, signal, check, provider, model, network,
          systemPrompt: [systemPrompt, hostNote].filter(Boolean).join('\n\n'),
          session: lease.session, skill, methodPackage, codemode, tools: [...selected, ...pluginTools], context: input.context,
          thinkingLevel: settings.getDefaultThinkingLevel(), autoCompaction: settings.getCompactionEnabled(),
          maxRetries: settings.getRetryEnabled() ? undefined : 0,
          missingMethodConfig: methodPackage ? lease.missingMethodConfig : undefined,
          verifyModel(actual) {
            if (!isDeepStrictEqual(modelIdentity(actual), target)) throw Error('Pi 模型来源或能力已变更')
          },
          onEvent(event) { live.onEvent(event); extensions?.onEvent?.(event); input.onEvent?.(event) } },
          start && { ...start, verifyWriter: lease.verifyWriter })
        await live.bind(execution)
        check()
        const peer = execution
        value = await perform({ ...peer, async prompt(input, onInput, onStaleReply) {
          await extensions?.beforeAgentStart?.(input.text)
          check()
          const answer = await peer.prompt(input, onInput, onStaleReply)
          await extensions?.afterPrompt?.()
          return answer
        } }, live.compact)
      } finally {
        try { await live.close() } finally { await extensions?.close() }
      }
      check()
    } catch (error) {
      await execution?.close()
      throw error
    }
    const peer = execution
    const restored = await lease.reclaim({
      async entries() {
        const snapshot = await peer.entries()
        const last = snapshot.entries.at(-1)
        if (last?.type !== 'custom' || last.customType !== `switchboard.${owner.kind}` || last.data !== owner.id)
          throw Error('未核实本次派发结束')
        return snapshot
      },
      close: peer.close,
    })
    return { value, restored }
  }
  return { pin, model: structuredClone(target.model), enabled, run, close, fresh: start?.claim?.manager }
}
