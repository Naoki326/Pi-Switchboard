import { isJsonRpcRequest, LATEST_PROTOCOL_VERSION, type CallToolResult, type Tool } from '@earendil-works/pi-mcp'
import { createInMemoryTransportPair } from '@earendil-works/pi-mcp/testing'

export type McpOperation = Tool & {
  accepts?(args: Record<string, unknown>): boolean
  invoke(id: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult>
}

export async function mcpToolTransport(name: string, operations: readonly McpOperation[], scope?: AbortSignal) {
  const { client, server } = createInMemoryTransportPair()
  const tools = new Map(operations.map(({ accepts, invoke, ...tool }) => [tool.name, { accepts, invoke, tool }]))
  const pending = new Map<string | number, AbortController>()
  server.onClose(() => { for (const controller of pending.values()) controller.abort() })
  server.onMessage(message => {
    if ('method' in message && message.method === 'notifications/cancelled') {
      const id = (message.params as { requestId?: string | number } | undefined)?.requestId
      if (id !== undefined) pending.get(id)?.abort()
    }
    if (!isJsonRpcRequest(message)) return
    const { method, params, id } = message
    const base = { jsonrpc: '2.0' as const, id }
    const respond = (result: unknown) => server.send({ ...base, result })
    const refuse = (code: number, message: string) => server.send({ ...base, error: { code, message } })
    async function handle() {
      if (method === 'initialize') return respond({ protocolVersion: LATEST_PROTOCOL_VERSION,
        serverInfo: { name, version: '1' }, capabilities: { tools: {} } })
      if (method === 'ping') return respond({})
      if (method === 'tools/list') return respond({ tools: Array.from(tools.values(), ({ tool }) => tool) })
      if (method !== 'tools/call') return refuse(-32601, '不支持的 MCP 方法')
      const input = params as { name?: string; arguments?: Record<string, unknown> } | undefined
      const entry = input?.name && tools.get(input.name)
      const args = input?.arguments ?? {}
      if (!entry || typeof args !== 'object' || Array.isArray(args) || entry.accepts?.(args) === false)
        return refuse(-32602, '工作台工具或参数无效')
      const controller = new AbortController()
      const signal = scope ? AbortSignal.any([scope, controller.signal]) : controller.signal
      pending.set(id, controller)
      let result: CallToolResult
      try {
        signal.throwIfAborted()
        result = await entry.invoke(String(id), args, signal)
      } catch (error) {
        result = { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : '工作台工具失败' }] }
      } finally { pending.delete(id) }
      if (!controller.signal.aborted) await respond(result)
    }
    void handle().catch(error => { if (!scope?.aborted) server.emitError(error) })
  })
  await server.start()
  return client
}
