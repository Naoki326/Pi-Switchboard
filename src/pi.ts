import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  createBashToolDefinition, createEditToolDefinition, createWriteToolDefinition, createReadToolDefinition,
  defineTool, type ToolDefinition, createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager,
} from '@earendil-works/pi-coding-agent'
import { coordination, type Collaboration } from './coordination.ts'
import { sessionPreferences } from './capabilities.ts'
import { mcpTools } from './mcp.ts'
import { Type } from 'typebox'
import type { Workspace } from './development.ts'
import type { Agent, Run } from './model.ts'

interface Investigation {
  db: DatabaseSync
  dir: string
  id: string
  prompt: string
  agent: Agent
  cwd: string | null
  signal: AbortSignal
  team?: Collaboration
  workspace?: Workspace
  access?: Run['access']
}

const labels = new Map([
  ['load_skill','加载技能'], ['bash','执行命令'], ['edit','编辑'], ['write','写入'], ['ls','列目录'], ['grep','搜索'], ['read','读取'], ['post_board','发布发现'],
  ['dispatch_team','安排分工'], ['ask_human','请求决定'], ['read_board','查看黑板'], ['consult','定向咨询'], ['request_review','邀请复核'],
])
const now = () => new Date().toISOString()

export function developmentTools(cwd: string, workspace: Workspace): ToolDefinition[] {
  const operations = {
    access: workspace.access,
    readFile: async (path: string) => Buffer.from(await workspace.read(path)),
    writeFile: workspace.write,
    mkdir: workspace.mkdirParent,
  }
  const tools: ToolDefinition[] = [
    defineTool(createReadToolDefinition(cwd, { operations })),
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
  return tools.map(tool => ({ ...tool, executionMode: 'sequential' }))
}

export async function investigate({ db, dir, id, prompt, agent, cwd: project, signal, team, workspace, access }: Investigation): Promise<'succeeded' | 'stopped'> {
  if (signal.aborted) return 'stopped'
  const cwd = project ?? dir
  const scope = workspace
    ? (access === 'inspect' ? '在指定版本的验证副本中独立核对，可以编辑和测试，临时修改不进入交付。区分原版本证据与实验结果。'
        : '在独立副本工作。按目标决定是否修改代码，调查只需给出证据。修改后用 bash 构建或测试，说明结果和未验证项。') +
      '先读项目约定。使用相对路径。Linux 命令断网，工作目录 /work，匹配的依赖预装在 /node_modules。没有原仓库的 Git 元数据、凭据或发布权限。不要提交、合并或部署。'
    : '独立调研。根据工作材料和可用工具分析，区分事实、推断和待查内容。不访问本机目录，不虚构来源。'
  const mcp = mcpTools(dir, agent.name + (team ? ' · 工作 #' + team.taskId : '') + ' · ' + id, signal)
  const agentDir = join(dir, 'agent')
  const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false })
  try {
    const model = modelRuntime.getModel(agent.provider, agent.model)
    if (!model) throw Error('Pi 未找到该模型，请检查模型配置或编辑 Agent')
    const { settingsManager, appendSystemPromptOverride, tools } = sessionPreferences(dir)
    const collaboration = team && coordination(db, id, agent, project, signal, team)
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager, noExtensions: true, noContextFiles: true,
      noSkills: true, noPromptTemplates: true, noThemes: true,
      appendSystemPrompt: [], appendSystemPromptOverride,
      systemPrompt: `你是 ${agent.name}。职责：${agent.role}\n${scope}用中文回答，先给结论，再逐项对照验收要求，说明尚未核实的部分。不要代替用户验收。\n${collaboration?.instructions ?? ''}`,
    })
    await resourceLoader.reload()
    const fileTools = workspace ? developmentTools(cwd, workspace) : []
    const { session } = await createAgentSession({
      cwd, agentDir, modelRuntime, model, settingsManager, resourceLoader,
      sessionManager: SessionManager.create(cwd, join(dir, 'sessions')),
      noTools: 'builtin', customTools: [...fileTools, ...tools, ...mcp.tools, ...collaboration?.tools ?? []],
    })
    let reason: string | undefined
    let error: string | undefined
    const calls = new Map<string, number | bigint>()
    const begin = db.prepare('INSERT INTO activity(runId, tool, path, detail, startedAt) VALUES (?,?,?,?,?)')
    const end = db.prepare('UPDATE activity SET result=?, failed=?, endedAt=?, exitCode=? WHERE id=?')
    const append = db.prepare('UPDATE runs SET output = output || ? WHERE id = ?')
    const last = db.prepare('UPDATE runs SET lastActivity=? WHERE id=?')
    const abort = () => { void session.abort() }
    signal.addEventListener('abort', abort)
    const unsubscribe = session.subscribe(event => {
      if (event.type === 'agent_start' && signal.aborted) abort()
      if (event.type === 'tool_execution_start') {
        const args = event.args ?? {}
        const path = typeof args.path === 'string' ? args.path : ''
        const offset = Number.isInteger(args.offset) ? args.offset : undefined
        const limit = Number.isInteger(args.limit) ? args.limit : undefined
        const detail = event.toolName === 'load_skill' ? args.name : event.toolName === 'mcp_call' ? `${args.server} / ${args.tool}` : typeof args.command === 'string' ? args.command : typeof args.pattern === 'string' ? args.pattern :
          offset || limit ? `第 ${offset ?? 1} 行起${limit ? '，最多 ' + limit + ' 行' : ''}` : ''
        const row = begin.run(id, event.toolName, path, detail, now())
        calls.set(event.toolCallId, row.lastInsertRowid)
        const label = labels.get(event.toolName) ?? event.toolName
        last.run(`${label} ${event.toolName === 'bash' ? detail : path}`, id)
      }
      if (event.type === 'tool_execution_end') {
        const row = calls.get(event.toolCallId)
        if (row !== undefined) {
          const text = event.result.content.map((c: { text?: string }) => c.text).join('\n')
          end.run(event.toolName === 'consult' && !event.isError ? '已收回信，原文保留在信箱' : text, Number(event.isError), now(), event.result.structuredContent?.exit_code ?? null, row)
          calls.delete(event.toolCallId)
        }
      }
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
        append.run(event.assistantMessageEvent.delta, id)
      }
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        reason = event.message.stopReason
        error = event.message.errorMessage
        const text = event.message.content.map(c => c.type === 'text' ? c.text : '').join('')
        if (reason === 'toolUse' && text.trim()) {
          const note = begin.run(id, 'note', '', '', now())
          end.run(text, 0, now(), null, note.lastInsertRowid)
        }
        if (reason === 'toolUse' || reason === 'stop') {
          db.prepare('UPDATE runs SET output=? WHERE id=?').run(reason === 'stop' ? text : '', id)
        }
      }
    })
    try {
      if (signal.aborted) return 'stopped'
      db.prepare('UPDATE runs SET sessionId = ?, file = ? WHERE id = ?')
        .run(session.sessionId, session.sessionFile!, id)
      await session.prompt(prompt, { expandPromptTemplates: false })
      if (signal.aborted || reason === 'aborted') return 'stopped'
      if (reason !== 'stop') throw Error(error || '会话未正常结束')
      return 'succeeded'
    } finally {
      signal.removeEventListener('abort', abort)
      unsubscribe()
      session.dispose()
    }
  } finally { await Promise.all([mcp.close(), modelRuntime.dispose()]) }
}
