import { extname } from 'node:path'
import { validateToolArguments, type Api, type Model } from '@earendil-works/pi-ai'
import {
  createBashToolDefinition, createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition,
  defineTool, type ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { Workspace } from './development.ts'
import { mcpTools } from './mcp.ts'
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

// A native definition with the same name but default operations would read the host.
const isolated = new WeakMap<ToolDefinition, PiExecutionTool['execute']>()
const imageTypes = new Map([['.png','image/png'], ['.jpg','image/jpeg'], ['.jpeg','image/jpeg'], ['.webp','image/webp'], ['.gif','image/gif'], ['.bmp','image/bmp']])

export function piWorkspaceTools(cwd: string, workspace: Workspace, model: Pick<Model<Api>, 'id' | 'input' | 'inputLimits'>): ToolDefinition[] {
  const operations = {
    access: workspace.access,
    readFile: workspace.readFile,
    detectImageMimeType: async (path: string) => imageTypes.get(extname(path).toLowerCase()),
    writeFile: workspace.write,
    mkdir: workspace.mkdirParent,
  }
  const read = defineTool(createReadToolDefinition(cwd, { operations, resizeOptions: model.inputLimits?.images?.resize }))
  const tools: ToolDefinition[] = [
    read,
    defineTool({
      name: 'ls', label: '列目录', description: '列出开发工作区的相对目录，根目录用 .',
      parameters: Type.Object({ path: Type.String() }),
      async execute(_, { path }) {
        return { content: [{ type: 'text', text: await workspace.list(path) }], details: undefined }
      },
    }),
    defineTool({
      name: 'grep', label: '搜索', description: '在工作副本中递归搜索字面文本。',
      parameters: Type.Object({ path: Type.String(), pattern: Type.String() }),
      async execute(_, { path, pattern }) {
        return { content: [{ type: 'text', text: await workspace.grep(path, pattern) }], details: undefined }
      },
    }),
    defineTool(createEditToolDefinition(cwd, { operations })),
    defineTool(createWriteToolDefinition(cwd, { operations })),
    defineTool(createBashToolDefinition(cwd, {
      exposeSessionEnvironment: false,
      operations: {
        async exec(command, _, { signal, timeout, onData }) {
          const { code } = await workspace.command(command, signal, timeout, onData)
          return { exitCode: code }
        },
      },
    })),
  ]
  for (const tool of tools) {
    tool.executionMode = 'sequential'
    isolated.set(tool, tool.execute as PiExecutionTool['execute'])
  }
  if (!model.input.includes('image')) {
    const modelId = model.id
    const readFile = isolated.get(read)!
    isolated.set(read, async (...args) => {
      const result = await readFile(...args)
      if (result.content.some(part => part.type === 'image')) result.details = { imageUnsupportedByModel: modelId }
      return result
    })
  }
  return tools
}

export function piMcpTools(...[dir, source, signal, flags, mail, management, journal]: Parameters<typeof mcpTools>) {
  const mcp = mcpTools(dir, source, signal, flags, mail, management, journal, 'pi')
  for (const tool of mcp.tools) isolated.set(tool, tool.execute as PiExecutionTool['execute'])
  return mcp
}

type Hooks = {
  journal?: ActionJournal
  checkpoint?: () => Promise<void>
  plugins?: readonly ToolDefinition[]
}

export function piTools(tools: readonly ToolDefinition[], { journal, checkpoint, plugins = [] }: Hooks = {}): PiExecutionTool[] {
  for (const tool of tools) {
    if (!business.has(tool.name) && !isolated.has(tool)) throw Error(`未核实的 Pi 宿主工具：${tool.name}`)
  }
  for (const { name, exposure } of plugins) {
    if (business.has(name) || ['read', 'write', 'edit', 'bash', 'ls', 'grep', 'mcp_call', 'mcp_list', 'image_gen', 'codemode'].includes(name))
      throw Error(`插件与保留工具重名：${name}`)
    if (exposure && exposure !== 'direct') throw Error(`插件工具 ${name} 尚不支持 ${exposure}`)
  }
  return [...tools, ...plugins].map(tool => {
    const { name, label, description, parameters, outputSchema, executionMode, promptSnippet, promptGuidelines } = tool
    const execute = isolated.get(tool) ?? tool.execute as PiExecutionTool['execute']
    const rawInput = name === 'prepare_artifact' || name === 'prepare_handback'
    return {
      name, label, description, parameters, outputSchema, executionMode, promptSnippet, promptGuidelines, rawInput,
      mcp: business.has(name) && name !== 'load_skill',
      async execute(id, params, signal, update) {
        signal.throwIfAborted()
        const args = name === 'edit' && tool.prepareArguments ? tool.prepareArguments(params) : params
        const input = rawInput ? args : validateToolArguments(tool, { type: 'toolCall', id, name, arguments: args })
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
