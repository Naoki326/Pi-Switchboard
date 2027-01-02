import { Role, type AgentCard, type Message, type Part, type Task, type TaskStatus } from '@a2a-js/sdk'
import { Client, JsonRpcTransportFactory } from '@a2a-js/sdk/client'
import { Agent, Dispatcher1Wrapper } from 'undici'

export { Role, TaskState } from '@a2a-js/sdk'
export type { Artifact as A2aArtifact, Message as A2aMessage, Part as A2aPart } from '@a2a-js/sdk'

export type A2aPeerBinding = { endpoint: string; tenant?: string }
export type A2aSendInput = {
  messageId: string
  parts: readonly (Partial<Part> & { content: NonNullable<Part['content']> })[]
  metadata?: Message['metadata']
  contextId?: string
  taskId?: string
}
export type A2aTask = Task & { status: TaskStatus }
export type A2aSendResult = { kind: 'message'; message: Message } | { kind: 'task'; task: A2aTask }
export type A2aClient = {
  readonly card: AgentCard
  readonly endpoint: string
  readonly protocolVersion: '1.0'
  send(input: A2aSendInput, signal?: AbortSignal): Promise<A2aSendResult>
  getTask(taskId: string, signal?: AbortSignal): Promise<A2aTask>
  cancelTask(taskId: string, signal?: AbortSignal): Promise<A2aTask>
}

const protocolVersion = '1.0'
const direct = new Dispatcher1Wrapper(new Agent({ maxResponseSize: 8 * 1024 * 1024 }))

const labFetch: typeof fetch = (url, init) => {
  const options = { ...init, dispatcher: direct, redirect: 'error', credentials: 'omit' } as const
  return fetch(url, options)
}

type PartList<T> = { parts?: T[] }
type PayloadParts<T> = PartList<T> & {
  artifacts?: PartList<T>[]
  history?: PartList<T>[]
  status?: { message?: PartList<T> }
}

function visitParts<T>(payload: PayloadParts<T>, visit: (part: T) => void) {
  const lists = [payload.parts, payload.status?.message?.parts]
  for (const entries of [payload.artifacts, payload.history]) {
    if (Array.isArray(entries)) for (const entry of entries) lists.push(entry?.parts)
  }
  for (const list of lists) if (Array.isArray(list)) list.forEach(visit)
}

// SDK 1.3.0's ProtoJSON decoder treats an explicit data:null as an absent oneof.
const wireNull = Symbol('A2A data:null')
const rpcFetch: typeof fetch = async (url, init) => {
  const response = await labFetch(url, init)
  const read = response.json.bind(response)
  response.json = async () => {
    type WireParts = PayloadParts<{ data?: unknown }>
    const body: { result?: WireParts & { task?: WireParts; message?: WireParts } } | null = await read()
    for (const payload of [body?.result, body?.result?.task, body?.result?.message]) {
      if (payload) visitParts(payload, part => { if (part?.data === null) part.data = wireNull })
    }
    return body
  }
  return response
}

function restoreNullParts(payload: Message | Task) {
  visitParts(payload, part => {
    if (part.content?.$case === 'data' && part.content.value === wireNull) part.content.value = null
  })
}

function taskSnapshot(task: Task, expectedId?: string): A2aTask {
  const { status } = task
  if (!task.id || !task.contextId || !status || (expectedId !== undefined && task.id !== expectedId)) {
    throw Error('A2A returned an invalid or mismatched Task')
  }
  restoreNullParts(task)
  return { ...task, status }
}

export async function discoverA2aClient(binding: A2aPeerBinding, signal?: AbortSignal): Promise<A2aClient> {
  if (process.env.SWITCHBOARD_LAB !== '1') throw Error('A2A is available only in SWITCHBOARD_LAB')
  const { endpoint, tenant = '' } = binding
  const url = URL.parse(endpoint)
  if (!/^http:\/\/127\.0\.0\.1:\d+(?:\/|$)/.test(endpoint) || !url ||
      url.username || url.password || url.href.includes('?') || url.href.includes('#')) {
    throw Error('A2A requires an explicitly bound HTTP 127.0.0.1 endpoint with a port and no credentials, query or fragment')
  }
  const response = await labFetch(new URL('/.well-known/agent-card.json', url.origin), {
    headers: { Accept: 'application/json', 'A2A-Version': protocolVersion }, signal,
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw Error(`A2A Agent Card request returned HTTP ${response.status}`)
  }
  const card = await response.json() as AgentCard | null
  if (typeof card?.name !== 'string' || !card.name || !Array.isArray(card.supportedInterfaces) ||
      !card.supportedInterfaces.some(entry => entry?.protocolVersion === protocolVersion &&
        entry.protocolBinding === 'JSONRPC' && (entry.tenant ?? '') === tenant &&
        typeof entry.url === 'string' && URL.parse(entry.url)?.href === url.href)) {
    throw Error('A2A Agent Card does not advertise the host-bound JSON-RPC 1.0 endpoint and tenant')
  }
  const transport = await new JsonRpcTransportFactory({ fetchImpl: rpcFetch }).create(url.href, card)
  const client = new Client(transport, card, { polling: true })

  return {
    card, endpoint, protocolVersion,
    async send({ messageId, parts, metadata, contextId = '', taskId = '' }, signal) {
      if (!messageId || !parts.length) throw Error('A2A send requires a host messageId and at least one part')
      const result = await client.sendMessage({
        tenant, metadata: undefined, configuration: { returnImmediately: true, acceptedOutputModes: [],
          taskPushNotificationConfig: undefined, historyLength: 0 },
        message: {
          messageId, contextId, taskId, role: Role.ROLE_USER,
          parts: parts.map(({ content, filename = '', mediaType = '', metadata }) => ({ content, filename, mediaType, metadata })),
          metadata, extensions: [], referenceTaskIds: [],
        },
      }, { signal })
      if ('messageId' in result) {
        if (!result.messageId || !result.contextId || result.role !== Role.ROLE_AGENT || !result.parts.length) {
          throw Error('A2A returned an invalid direct Message')
        }
        restoreNullParts(result)
        return { kind: 'message', message: result }
      }
      return { kind: 'task', task: taskSnapshot(result, taskId || undefined) }
    },
    async getTask(id, signal) {
      return taskSnapshot(await client.getTask({ id, tenant }, { signal }), id)
    },
    async cancelTask(id, signal) {
      return taskSnapshot(await client.cancelTask({ id, tenant, metadata: undefined }, { signal }), id)
    },
  }
}
