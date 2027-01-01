import { AsyncLocalStorage } from 'node:async_hooks'
import { Agent, EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from 'undici'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import type { Model } from './model.ts'
import type { DatabaseSync } from 'node:sqlite'
import { outbound, type RequestOwner, type StreamReceipt } from './outbound.ts'

export type Network = { mode: 'system' } | { mode: 'direct' } | { mode: 'custom'; url: string; noProxy: string }
export type NetworkView = { mode: Network['mode']; address?: string; noProxy?: string; authenticated?: boolean }

export function parseNetwork(input: Partial<Network> | null, saved?: Network): Network {
  if (input?.mode === 'direct' || input?.mode === 'system') return { mode: input.mode }
  if (input?.mode !== 'custom') throw Error('请选择网络代理方式')
  const address = input.url ?? (saved?.mode === 'custom' ? saved.url : undefined)
  if (typeof address !== 'string' || !URL.canParse(address) || typeof input.noProxy !== 'string') throw Error('请填写有效的 HTTP 或 HTTPS 代理地址')
  const url = new URL(address)
  if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' || url.search || url.hash) {
    throw Error('请使用 HTTP 或 HTTPS 代理地址，不含路径、查询或片段')
  }
  return { mode: 'custom', url: url.href, noProxy: input.noProxy.trim() }
}

export function networkView(config: Network): NetworkView {
  if (config.mode !== 'custom') return { mode: config.mode }
  const url = new URL(config.url)
  return { mode: 'custom', address: url.origin, authenticated: !!(url.username || url.password), noProxy: config.noProxy }
}

// Pi 的 OAuth 刷新也使用全局 fetch。只路由模型调用的异步上下文，不切换进程环境或其他会话的代理。
const route = new AsyncLocalStorage<Dispatcher>()
setGlobalDispatcher(getGlobalDispatcher().compose(next => (options, handler) => {
  const dispatcher = route.getStore()
  return dispatcher ? dispatcher.dispatch(options, handler) : next(options, handler)
}))

// A single-image provider may internally retry a transport failure or 5xx.
// Limit this asynchronous call alone; never switch proxy, credentials or other sessions.
export function imageRoute(dispatcher: Dispatcher, expires: number) {
  let sent = false
  return dispatcher.compose(next => (options, handler) => {
    if (sent || Date.now() >= expires || options.method !== 'POST' || !/\/images\/(generations|edits)$/.test(options.path))
      throw Error('单图传输不匹配、已发出或超时，禁止重发')
    sent = true
    return next(options, handler)
  })
}

function connection(config: Network) {
  if (config.mode === 'direct') return new Agent()
  if (config.mode === 'system') return new EnvHttpProxyAgent()
  return new EnvHttpProxyAgent({ httpProxy: config.url, httpsProxy: config.url, noProxy: config.noProxy })
}

export async function withManagedNetwork<T>(db: DatabaseSync, owner: RequestOwner, config: Network,
    operation: () => Promise<T>, signal?: AbortSignal) {
  const dispatcher = connection(config)
  try { return await route.run(outbound(db).route(dispatcher, owner, signal), operation) }
  finally { void dispatcher.close() }
}

export function managedFetch(db: DatabaseSync, owner: RequestOwner, config: Network, url: string | URL, init: RequestInit) {
  return withManagedNetwork(db, owner, config, () => fetch(url, { ...init, redirect: 'manual' }), init.signal ?? undefined)
}

// Bedrock uses its own AWS HTTP handler. Don't promise a hard cap for it or
// future adapters until their transport reaches this dispatcher.
const fetchApis = new Set([
  'openai-completions', 'openai-responses', 'azure-openai-responses', 'openai-codex-responses',
  'anthropic-messages', 'google-generative-ai', 'google-vertex', 'google-interactions', 'mistral-conversations',
  'openrouter-images', 'openrouter-chat-images', 'llama-cpp-classify', 'openai-decisions',
  'pi-messages', 'pi-image', 'pi-decision', 'pi-virtual',
])

export type SessionOwner = RequestOwner & {
  requiredModel?: { provider: string; id: string; missing(): Error }
}

export async function sessionRuntime(config: Network, db: DatabaseSync, { requiredModel, ...owner }: SessionOwner, signal?: AbortSignal) {
  const ledger = outbound(db)
  const runtime = await ModelRuntime.create({ allowModelNetwork: false })
  const dispatcher = connection(config)
  const lifetime = new AbortController()
  const session = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
  const managed = (request?: AbortSignal, expires?: number, receipt?: StreamReceipt) => ledger.route(dispatcher, owner,
    request ? AbortSignal.any([session, request]) : session, expires, receipt)
  type RequestOptions = { signal?: AbortSignal; fetch?: unknown }
  function modelRoute(api: string, options?: RequestOptions, receipt?: StreamReceipt) {
    if (ledger.explicitLimit && (!fetchApis.has(api) || (options?.fetch && options.fetch !== globalThis.fetch))) {
      throw Error('此模型传输未接入受管出口，无法执行已设定的来源上限')
    }
    return managed(options?.signal, undefined, receipt)
  }
  function modelStream(api: string, options: RequestOptions | undefined, start: () => ReturnType<ModelRuntime['stream']>) {
    const receipt: StreamReceipt = {}
    const events = route.run(modelRoute(api, options, receipt), start)
    // Iterator-only callers still need the receipt written. Result readers must see a failed write.
    const result = events.result().then(message => {
      const { stopReason } = message
      receipt.onEnd?.(stopReason === 'stop' || stopReason === 'toolUse' || stopReason === 'length')
      return message
    }, error => {
      receipt.onEnd?.(false)
      throw error
    })
    events.result = () => result
    void result.catch(() => console.warn('模型流收尾失败，未确认本次调用'))
    return events
  }
  // Only the opening lookup precedes isolation. Pi also returns undefined for a broken catalog.
  if (requiredModel) {
    const lookup = runtime.getModel.bind(runtime)
    runtime.getModel = (provider, id) => {
      runtime.getModel = lookup
      const model = lookup(provider, id)
      if (model === undefined && provider === requiredModel.provider && id === requiredModel.id && runtime.getError() === undefined)
        throw requiredModel.missing()
      return model
    }
  }
  const auth = runtime.getAuth.bind(runtime)
  runtime.getAuth = (target, options) => route.run(dispatcher, () =>
    typeof target === 'string' ? auth(target, options) : auth(target, options))
  const stream = runtime.streamSimple.bind(runtime)
  runtime.streamSimple = (model, context, options) => modelStream(model.api, options, () => {
    // Codex 的自动 WebSocket 连接不使用 HTTP 请求选项。固定走同一条 SSE 通道。
    const env = config.mode === 'system' || model.api !== 'bedrock-converse-stream' ? options?.env : { ...options?.env, ...(config.mode === 'direct'
      ? { NO_PROXY: '*' } : { HTTP_PROXY: config.url, HTTPS_PROXY: config.url, NO_PROXY: config.noProxy }) }
    return stream(model, context, { ...options, env, transport: 'sse' })
  })
  const raw = runtime.stream.bind(runtime)
  runtime.stream = (model, context, options) => modelStream(model.api, options, () =>
    raw(model, context, Object.assign({}, options, { transport: 'sse' as const })))
  const deferred = runtime.streamDeferred.bind(runtime)
  runtime.streamDeferred = (model, handle, options) => modelStream(model.api, options, () => deferred(model, handle, options))
  const cancel = runtime.cancelDeferred.bind(runtime)
  runtime.cancelDeferred = (model, handle, options) => route.run(modelRoute(model.api, options), () => cancel(model, handle, options))
  const images = runtime.generateImages.bind(runtime)
  runtime.generateImages = (model, context, options) => route.run(modelRoute(model.api, options), () => images(model, context, options))
  const classify = runtime.classify.bind(runtime)
  runtime.classify = (model, context, options) => route.run(modelRoute(model.api, options), () => classify(model, context, options))
  const dispose = runtime.dispose.bind(runtime)
  runtime.dispose = async () => {
    lifetime.abort()
    try { await dispose() } finally { await dispatcher.destroy() }
  }
  return Object.assign(runtime, {
    withNetwork: <T>(request: () => Promise<T>, expires?: number, stop?: AbortSignal) => {
      const target = managed(stop, expires)
      return route.run(expires === undefined ? target : imageRoute(target, expires), request)
    },
  })
}

export async function testNetwork(config: Network, target: Model) {
  const runtime = await ModelRuntime.create({ allowModelNetwork: false })
  try {
    const model = runtime.getModel(target?.provider, target?.model)
    if (!model?.baseUrl || !URL.canParse(model.baseUrl)) throw Error('请选择有服务地址的测试模型')
    const url = new URL(model.baseUrl)
    if (!['http:', 'https:'].includes(url.protocol)) throw Error('此模型没有 HTTP 服务地址')
    const dispatcher = connection(config)
    const start = Date.now()
    try {
      const response = await route.run(dispatcher, () => fetch(url.origin, {
        method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(10000),
      })).catch(() => { throw Error('连接失败，请检查代理、网络和服务地址') })
      if (response.status === 407) throw Error('代理认证失败')
      return { host: url.host, status: response.status, ms: Date.now() - start }
    } finally { await dispatcher.destroy() }
  } finally { await runtime.dispose() }
}
