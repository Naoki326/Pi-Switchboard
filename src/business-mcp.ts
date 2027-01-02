import { AsyncLocalStorage } from 'node:async_hooks'
import { McpClient, toLlmContent, type CallToolResult } from '@earendil-works/pi-mcp'
import { mcpToolTransport } from './mcp-tool-transport.ts'
import type { PiExecutionTool } from './pi-execution.ts'

const piCallId = new AsyncLocalStorage<string>()

export async function businessTransport(tools: readonly PiExecutionTool[], signal: AbortSignal) {
  const active = new Set<ReturnType<PiExecutionTool['execute']>>()
  const transport = await mcpToolTransport('switchboard-work', tools.filter(tool => tool.mcp).map(tool => ({
    name: tool.name, title: tool.label, description: tool.description, inputSchema: { ...tool.parameters },
    outputSchema: tool.outputSchema && { ...tool.outputSchema },
    async invoke(id, args, call): Promise<CallToolResult> {
      const execution = tool.execute(piCallId.getStore() ?? id, args, call, () => {})
      active.add(execution)
      try {
        const { content, isError, structuredContent, details, terminate, usage } = await execution
        return { content, isError, structuredContent, _meta: { details, terminate, usage } }
      } finally { active.delete(execution) }
    },
  })), signal)
  return { transport, async settle() { await Promise.allSettled(active) } }
}

export async function openBusinessTools(tools: readonly PiExecutionTool[], signal: AbortSignal) {
  if (!tools.some(tool => tool.mcp)) return { tools, close: async () => {} }
  const client = new McpClient({ name: 'switchboard-pi', version: '1', requestTimeoutMs: Infinity })
  try {
    const { transport, settle } = await businessTransport(tools, signal)
    await client.connect(transport)
    const declarations = new Map((await client.listTools({ signal })).map(tool => [tool.name, tool]))
    const connected = tools.map((tool): PiExecutionTool => {
      if (!tool.mcp) return tool
      const declaration = declarations.get(tool.name)
      if (!declaration) throw Error(`MCP 未发现本次工作工具：${tool.name}`)
      return { ...tool, parameters: declaration.inputSchema, outputSchema: declaration.outputSchema,
        async execute(id, params, call) {
          const result = await piCallId.run(id, () => client.callTool(tool.name, params, { signal: call }))
          const { details, terminate, usage } = result._meta ?? {}
          return { content: toLlmContent(result), details, isError: result.isError,
            structuredContent: result.structuredContent as Awaited<ReturnType<PiExecutionTool['execute']>>['structuredContent'],
            terminate: terminate === true, usage: usage as Awaited<ReturnType<PiExecutionTool['execute']>>['usage'] }
        },
      }
    })
    return { tools: connected, async close() {
      await client.close()
      await settle()
    } }
  } catch (error) {
    await client.close()
    throw error
  }
}
