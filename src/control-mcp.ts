import { isJsonRpcRequest, LATEST_PROTOCOL_VERSION, type JsonRpcRequest } from '@earendil-works/pi-mcp'
import { createInMemoryTransportPair } from '@earendil-works/pi-mcp/testing'
import { Value } from 'typebox/value'
import { commands, type ControlSession } from './management.ts'

export const controlName = 'pi-switchboard'
export const readOnlyCommands = commands.filter(t => t.readOnly).map(t => t.name)

// Each Pi session owns a separate pair. The model never supplies its principal,
// a control URL, an approval grant, or a workspace path. Discovery gets no host.
type Permission = (name: string, description: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<void>
export async function controlTransport(session?: ControlSession, permit?: Permission) {
  const { client, server } = createInMemoryTransportPair()
  const tools = commands.filter(t => !session || !t.chatOnly || session.kind === 'chat')
  const pending = new Map<string | number, AbortController>()
  async function handle({ method, params, id }: JsonRpcRequest) {
    if (method === 'initialize') return {
      protocolVersion: LATEST_PROTOCOL_VERSION, serverInfo: { name: controlName, version: '1' }, capabilities: { tools: {} },
    }
    if (method === 'ping') return {}
    if (method === 'tools/list') return { tools: tools.map(({ name, description, inputSchema, readOnly }) => ({
      name, description, inputSchema, annotations: { readOnlyHint: readOnly },
    })) }
    if (method !== 'tools/call') throw Error('不支持的 MCP 方法')
    const input = params as { name?: string; arguments?: unknown } | undefined
    const tool = tools.find(t => t.name === input?.name)
    const args = input?.arguments ?? {}
    if (!session || !tool || !Value.Check(tool.inputSchema, args)) throw Error('工作台工具或参数无效')
    const body = (text: string) => [{ type: 'text', text }]
    const controller = new AbortController()
    const signal = AbortSignal.any([session.signal, controller.signal])
    pending.set(id, controller)
    try {
      signal.throwIfAborted()
      if (!tool.readOnly) {
        if (!permit) throw Error('未提供工作台操作授权入口')
        await permit(tool.name, tool.description, args as Record<string, unknown>, signal)
      }
      signal.throwIfAborted()
      const result = await tool.run({ ...session, signal }, args)
      return { content: body(JSON.stringify(result)) }
    } catch (e) {
      return { isError: true, content: body(e instanceof Error ? e.message : '工作台操作失败') }
    } finally { pending.delete(id) }
  }
  server.onClose(() => { for (const c of pending.values()) c.abort() })
  server.onMessage(message => {
    if ('method' in message && message.method === 'notifications/cancelled') {
      pending.get((message.params as { requestId: string | number }).requestId)?.abort()
    }
    if (!isJsonRpcRequest(message)) return
    const base = { jsonrpc: '2.0' as const, id: message.id }
    void handle(message).then(
      result => server.send({ ...base, result }),
      error => server.send({ ...base, error: { code: message.method === 'tools/call' ? -32602 : -32601, message: error.message } }),
    ).catch(error => { if (!session?.signal.aborted) server.emitError(error) })
  })
  await server.start()
  return client
}
