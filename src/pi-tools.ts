import { validateToolArguments } from '@earendil-works/pi-ai'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { PiExecutionTool } from './pi-execution.ts'
import type { ActionJournal } from './run-actions.ts'

// Only host closures that work without an ExtensionToolContext belong here.
const business = new Set([
  'submit_delivery', 'complete_task', 'deliver_feedback', 'verify_feedback', 'record_documentation',
  'artifact_help', 'prepare_artifact', 'prepare_handback', 'check_artifact_view',
  'read_board', 'post_board', 'read_plan', 'plan_work', 'manage_work', 'verify_requirement', 'task_dependencies',
  'ask_human', 'dispatch_team', 'consult', 'request_review', 'read_children', 'review_child',
  'revise_child', 'integrate_candidate', 'conclude_overall', 'load_skill',
  'read_mail_attachment', 'read_reference', 'cite_reference', 'read_work_brief', 'prepare_handoff',
  'read_owner_evidence', 'read_work_records',
])

type Hooks = {
  journal?: ActionJournal
  checkpoint?: () => Promise<void>
  plugins?: readonly ToolDefinition[]
}

export function piTools(tools: readonly ToolDefinition[], { journal, checkpoint, plugins = [] }: Hooks = {}): PiExecutionTool[] {
  for (const { name } of tools) {
    if (!business.has(name)) throw Error(`未核实的 Pi 宿主工具：${name}`)
  }
  for (const { name, exposure } of plugins) {
    if (business.has(name) || ['read', 'write', 'edit', 'bash', 'ls', 'grep', 'mcp_call', 'mcp_list', 'image_gen', 'codemode'].includes(name))
      throw Error(`插件与保留工具重名：${name}`)
    if (exposure && exposure !== 'direct') throw Error(`插件工具 ${name} 尚不支持 ${exposure}`)
  }
  return [...tools, ...plugins].map(tool => {
    const { name, label, description, parameters, outputSchema, executionMode, promptSnippet, promptGuidelines } = tool
    const execute = tool.execute as PiExecutionTool['execute']
    return {
      name, label, description, parameters, outputSchema, executionMode, promptSnippet, promptGuidelines,
      async execute(id, params, signal, update) {
        signal.throwIfAborted()
        const input = validateToolArguments(tool, { type: 'toolCall', id, name, arguments: params })
        const finish = journal?.startTool(name, input, checkpoint)
        let failed = true
        try {
          const result = await execute(id, input, signal, update)
          signal.throwIfAborted()
          failed = result.isError === true
          return result
        } finally { await finish?.(failed) }
      },
    }
  })
}
