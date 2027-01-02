import { Value } from 'typebox/value'
import { fingerprint, type ActionJournal } from './run-actions.ts'
import { commands, executionScope, type ControlSession } from './management.ts'
import { mcpToolTransport } from './mcp-tool-transport.ts'

export const controlName = 'pi-switchboard'
export const readOnlyCommands = commands.filter(t => t.readOnly).map(t => t.name)

type Permission = (name: string, description: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<void>
export function controlTransport(session?: ControlSession, permit?: Permission, journal?: ActionJournal) {
  const tools = commands.filter(t => !session || !t.chatOnly || (session.kind === 'chat' &&
    (t.name !== 'task_repair_environment' || session.repairPlan)))
  return mcpToolTransport(controlName, tools.map(tool => ({
    name: tool.name, description: tool.description, inputSchema: { ...tool.inputSchema },
    annotations: { readOnlyHint: tool.readOnly },
    accepts: args => !!session && Value.Check(tool.inputSchema, args),
    async invoke(_, args, signal) {
      if (!session) throw Error('能力页仅支持发现')
      if (session.kind === 'chat' && session.selection) {
        if (tool.name === 'task_create') {
          const brief = args as { projectId: number | null; goal: string; context: string; criteria: string }
          brief.projectId = session.selection.resolve(brief.projectId, brief.goal, brief.context, brief.criteria)
        }
        if (session.selection.recordOnly && (['task_start', 'task_followup', 'task_team'].includes(tool.name) ||
            (tool.name === 'task_answer' && args.resume))) throw Error('本次只建档，不启动执行')
      }
      const expectedProjectId = executionScope(session, tool.name, args)
      if (!tool.readOnly) {
        if (!permit) throw Error('未提供工作台操作授权入口')
        const scopeKey = tool.name === 'task_answer' ? 'developmentProjectId' : 'projectId'
        const preview = expectedProjectId === undefined ? args : { ...args, [scopeKey]: expectedProjectId }
        await permit(tool.name, tool.description, preview, signal)
      }
      signal.throwIfAborted()
      const finish = !tool.readOnly && journal?.begin(`${controlName} / ${tool.name}`, fingerprint([controlName, tool.name, args]), {
        server: controlName, tool: tool.name, connection: fingerprint(null),
      })
      const result = await tool.run({ ...session, signal, expectedProjectId }, args)
      if (finish) finish()
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    },
  })), session?.signal)
}
