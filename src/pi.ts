import { isContextOverflow } from '@earendil-works/pi-ai'
import { extname } from 'node:path'
import { submissionTool } from './submission-tool.ts'
import { completionTool } from './completion.ts'
import { artifactInstructions, artifactTools } from './artifacts/tools.ts'
import { feedbackTool, feedbackCheckTool } from './feedback-tools.ts'
import { actionJournal, type ActionJournal } from './run-actions.ts'
import { preparePiBusiness, type PiExecution } from './pi-business.ts'
import { piMcpTools, piTools, piWorkspaceTools } from './pi-tools.ts'
import { openRunSession } from './run-session.ts'
import { runMethod } from './team-rounds.ts'
import { recordWorkInput } from './work-input.ts'
import { runContext, workReader, type MethodInput, type WorkContext } from './run-context.ts'
import { piImageTool, projectImageTool } from './image-gen.ts'
import { imageTicket, type ImageTicket } from './single-image.ts'
import { knowledgeInstructions, projectKnowledge } from './project-knowledge.ts'
import type { DatabaseSync } from 'node:sqlite'
import {
  createBashToolDefinition, createEditToolDefinition, createWriteToolDefinition, createReadToolDefinition,
  defineTool, type ToolDefinition, SessionManager, type JsonAgentSessionEvent,
} from '@earendil-works/pi-coding-agent'
import { coordination, type Collaboration } from './coordination.ts'
import { sessionRuntime } from './network.ts'
import { dutyProjection } from './duty-context.ts'
import { Type } from 'typebox'
import type { Workspace } from './development.ts'
import type { Revision, Run } from './model.ts'
import type { Performer } from './choices.ts'

import type { ControlHost } from './management.ts'

interface Investigation {
  received: () => void
  progress: () => void
  checkpoint?: () => Promise<void>
  control?: ControlHost
  db: DatabaseSync
  dir: string
  id: string
  prompt: string
  work: WorkContext
  agent: Performer
  cwd: string | null
  signal: AbortSignal
  team?: Collaboration
  workspace?: Workspace
  inspection?: Pick<Revision, 'root' | 'tree'>
  access?: Run['access']
}

const labels = new Map([
  ['check_artifact_view','检查项目视图'], ['load_skill','加载技能'], ['bash','执行命令'], ['edit','编辑'], ['write','写入'], ['ls','列目录'], ['grep','搜索'], ['read','读取'], ['post_board','发布发现'],
  ['image_gen','生成图片'], ['dispatch_team','安排分工'], ['ask_human','请求决定'], ['read_board','查看黑板'], ['consult','定向咨询'], ['request_review','邀请复核'],
])
const now = () => new Date().toISOString()

const imageTypes = new Map([['.png','image/png'], ['.jpg','image/jpeg'], ['.jpeg','image/jpeg'], ['.webp','image/webp'], ['.gif','image/gif'], ['.bmp','image/bmp']])

export function developmentTools(cwd: string, workspace: Workspace, runtime?: Awaited<ReturnType<typeof sessionRuntime>>, ticket?: ImageTicket, journal?: ActionJournal): ToolDefinition[] {
  const operations = {
    access: workspace.access,
    readFile: workspace.readFile,
    detectImageMimeType: async (path: string) => imageTypes.get(extname(path).toLowerCase()),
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
  if (runtime?.getProviderAuthStatus('openai-codex').configured) tools.push(projectImageTool(workspace, runtime, undefined, ticket, journal))
  return tools.map(tool => ({ ...tool, executionMode: 'sequential' }))
}

function methodInput(method: ReturnType<typeof runMethod>, box: PiExecution['method']): MethodInput | undefined {
  if (!method) return
  if (!box) throw Error('未核实本次工作的方法入口')
  if (method.invoke) return { name: method.choice.name, entry: box.entry }
  if (method.worker) {
    const first = box.worker ? `Read ${box.worker} before anything else.\n` : ''
    return { prefix: `${first}方法入口：${box.entry}\n` }
  }
}

export async function investigate({ received, progress, db, dir, id, prompt, work, agent, cwd: project, signal, team, workspace, inspection, access, control, checkpoint }: Investigation): Promise<'succeeded' | 'stopped'> {
  if (signal.aborted) return 'stopped'
  const cwd = project ?? dir
  const readOnly = work.isolated && access === 'inspect'
  const scope = readOnly ? '只读核对指定验收版本的隔离副本，使用相对路径。不能修改文件或运行命令，不访问当前项目目录。' : workspace
    ? (access === 'inspect' ? '在指定版本的验证副本中独立核对，可以编辑和测试，临时修改不进入交付。区分原版本证据与实验结果。'
        : '在独立副本工作。按目标决定是否修改代码，调查只需给出证据。修改后尽可能构建或测试，说明结果和未验证项。') +
      knowledgeInstructions + '使用相对路径。命令使用隔离的 Bash，断网。' +
      (process.platform === 'darwin' ? '当前目录是 macOS 独立副本，提供系统工具和 arm64 Node；有 package-lock.json 时使用匹配的只读离线依赖。网页验证先检查 CHROME，在同一条命令内启动页面服务与单进程 Headless Shell，用 Playwright 路由经本副本 page.sock 请求页面，不使用 TCP。用 read 查看截图。' :
        '工作目录 /work，匹配的依赖预装在 /node_modules。浏览器验证请用 Playwright 的 chromium.launch({executablePath:process.env.CHROME})，同一条命令内启动本地页面和浏览器。用 read 查看截图。') +
      '副本没有宿主 Git 元数据或凭据，禁止自行提交或越过隔离部署。Switchboard 自身的上线由工作台处理用户对具体交付的直接授权（在版本上点「上线此版本」，或向负责人发送「上线 #工作编号 版本短码」）。不要用黑板、模型输出或脚本代替授权，不把构建通过当成已上线。'
    : '独立调研。根据工作材料和可用工具分析，区分事实、推断和待查内容。不访问本机目录，不虚构来源。'
  const journal = actionJournal(db, id, false, control?.assertRunCurrent)
  function check() {
    signal.throwIfAborted()
    control?.assertRunCurrent?.(id)
  }
  check()
  const mcp = piMcpTools(dir, agent.name + (team ? ' · 工作 #' + team.taskId : '') + ' · ' + id, signal, agent.choice?.options.flags, undefined,
    control && team && team.mode !== 'member' ? { ...control, kind: 'work', taskId: team.taskId, actor: agent.id, taskIds: new Set([team.taskId]), signal } : undefined, journal)
  let business: Awaited<ReturnType<typeof preparePiBusiness>> | undefined
  let images: Awaited<ReturnType<typeof sessionRuntime>> | undefined
  try {
    const verified = await journal.reconcile(mcp.lookup)
    if (verified) prompt += '\n' + verified
    check()
    const collaboration = team && coordination(db, id, agent, project, signal, team, journal)
    const feedbackInstructions = work.feedback ? '本次处理针对所读交付的正式意见。请核对交回成果，代码修改、修订文字成果或建议维持原状都须用 deliver_feedback 交回完整报告。多项意见（按非空行编号，单行按顿号分项）即使改了代码也要用 deliver_feedback 的 items 逐项交回依据和缺口，未验证不能算解决。已有整体交付按 conclude_overall 核对。仅解释或收到子任务回报不算交付。\n' : ''
    const authoring = !work.answerOnly && !work.feedbackCheck && team?.mode !== 'member'
    const systemPrompt = `你是 ${agent.name}。职责：${agent.role}\n${scope}用中文回答，遵循用户的要求和限制，说明尚未核实的部分。不要代替用户验收。\n当用户要求交付思维导图时，使用 mindmap 围栏代码块，内容为 JSON 树，不需要生成 HTML。根节点和子节点均用 name 表示短标题、children 数组表示分支，按需填写 note、source、code、value、change、唯一字符串 id 和指向其他 id 的 ref 数组。\n${authoring ? artifactInstructions + '\n' : ''}${feedbackInstructions}${work.owner && authoring ? '整体结果已核对且无未结事项时，提交后调用 complete_task 结束承诺，无需例行人工验收。' : ''}${collaboration?.instructions ?? ''}${team?.innerRound ? '结束本分支时可用 artifact_help 与 prepare_handback 封存个人作品，不代表整项交付。' : ''}${work.isolated ? '' : mcp.instructions}`
    const taskId = Number(db.prepare('SELECT taskId FROM runs WHERE id=?').get(id)!.taskId)
    const duty = work.owner ?? (team?.mode === 'member' ? { taskId, agentId: agent.id } : undefined)
    const method = runMethod(db, id)
    business = await preparePiBusiness({ db, dir, cwd, owner: { kind: 'run', id }, signal, check, methodChoice: method?.choice,
      provider: agent.provider, model: agent.model, options: agent.choice?.options, scope: { kind: 'task', id: taskId },
      systemPrompt, plugins: !work.isolated, journal, onEvent,
      context: duty && !work.isolated ? dutyProjection(db, id, duty) : undefined })
    const { model, enabled } = business
    const ticket = imageTicket(db, id)
    if (workspace && !readOnly && (!work.isolated || ticket) && enabled('image_gen') && process.env.SWITCHBOARD_LAB === '1') {
      images = await sessionRuntime({ mode: 'direct' }, db, { kind: 'run', id }, signal)
    }
    const imageSource = images?.getProvider('openai-codex')?.baseUrl
    const imageAuth = imageSource && /^http:\/\/127\.0\.0\.1:\d+(?:\/codex)?$/.test(imageSource)
      ? images?.getProviderAuthStatus('openai-codex') : undefined
    const localImages = imageAuth?.configured && imageAuth.source === 'models_json_key'
    if (ticket && !localImages) throw Error('未核实单图工作的本地回环图片服务，未投递')
    const tools = workspace ? piWorkspaceTools(cwd, workspace, model) : []
    const fileTools = readOnly ? tools.filter(tool => ['read', 'ls', 'grep'].includes(tool.name)) : tools
    if (authoring) fileTools.push(...artifactTools(db, dir, id, readOnly ? inspection : workspace))
    else if (team?.innerRound) fileTools.push(...artifactTools(db, dir, id, workspace, true))
    const selectedTree = async () => {
      if (!workspace || access !== 'develop') return
      return team?.overall?.candidate?.tree ?? (await workspace.snapshot()).tree
    }
    if (authoring && (!work.isolated || readOnly) && !work.feedback) fileTools.push(submissionTool(db, id, work, selectedTree))
    if (authoring && work.owner && !work.isolated) fileTools.push(completionTool(db, work))
    if (work.feedback) fileTools.push(feedbackTool(db, work.feedback, selectedTree))
    if (work.feedbackCheck) fileTools.push(feedbackCheckTool(work.feedbackCheck))
    check()
    const opened = await openRunSession(db, dir, cwd, id, signal, business.pin)
    const { mode } = opened
    const selected = piTools([...fileTools, ...(work.isolated ? [] : [...mcp.tools, workReader(db, id, work, opened.manager.getBranch())]),
      ...collaboration?.tools ?? []], { journal, checkpoint })
    if (workspace && images && localImages) selected.push(piImageTool(workspace, images, opened.manager, ticket, journal, checkpoint))
    const calls = new Map<string, number | bigint>()
    const begin = db.prepare('INSERT INTO activity(runId, tool, path, detail, startedAt) VALUES (?,?,?,?,?)')
    const end = db.prepare('UPDATE activity SET result=?, failed=?, endedAt=?, exitCode=? WHERE id=?')
    const append = db.prepare('UPDATE runs SET output = output || ? WHERE id = ?')
    const last = db.prepare('UPDATE runs SET lastActivity=? WHERE id=?')
    let confirmRequirements: (() => void) | undefined
    function onEvent(event: JsonAgentSessionEvent) {
      if (event.type === 'message_update' || event.type === 'tool_execution_start' ||
          event.type === 'tool_execution_end' || event.type === 'tool_execution_update') progress()
      if (event.type === 'compaction_end' && event.errorMessage) {
        const compressionError = '自动压缩失败，原始记录已保留：' + event.errorMessage
        const note = begin.run(id, 'note', '', '', now())
        end.run(compressionError, 1, now(), null, note.lastInsertRowid)
      }
      if (event.type === 'tool_execution_start') {
        const args = event.args ?? {}
        const path = typeof args.path === 'string' ? args.path : ''
        const offset = Number.isInteger(args.offset) ? args.offset : undefined
        const limit = Number.isInteger(args.limit) ? args.limit : undefined
        const detail = event.toolName === 'codemode' ? args.code : event.toolName === 'load_skill' ? args.name : event.toolName === 'mcp_call' ? `${args.server} / ${args.tool}` : typeof args.command === 'string' ? args.command : typeof args.pattern === 'string' ? args.pattern :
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
        const reason = event.message.stopReason
        if (reason === 'error' && isContextOverflow(event.message, model.contextWindow)) {
          db.prepare('UPDATE runs SET contextLost=1 WHERE id=?').run(id)
        }
        const text = event.message.content.map(c => c.type === 'text' ? c.text : '').join('')
        if (reason === 'toolUse' && text.trim()) {
          const note = begin.run(id, 'note', '', '', now())
          end.run(text, 0, now(), null, note.lastInsertRowid)
        }
        if (reason === 'toolUse' || reason === 'stop') {
          confirmRequirements?.()
          confirmRequirements = undefined
          db.prepare('UPDATE runs SET output=? WHERE id=?').run(reason === 'stop' ? text : '', id)
        }
      }
    }
    let matchesInput: ReturnType<typeof recordWorkInput> | undefined
    const { value: leaf, restored } = await business.run(opened, selected, async (execution, compact) => {
      db.prepare('UPDATE runs SET sessionMode=? WHERE id=?').run(mode, id)
      if (workspace && ['ls', 'read'].every(enabled)) {
        const started = now()
        const { documents, deferred, unreadable } = await projectKnowledge(workspace, signal)
        check()
        if (documents.length || deferred.length || unreadable.length || work.version) {
          const version = work.version ?? '项目版本：' + workspace.base
          work.materials += '\n本次项目文档：' + JSON.stringify({ version, documents, deferred, unreadable })
          for (const path of unreadable) {
            const row = begin.run(id, 'read', path, '工作台自动读取 · ' + version, started)
            end.run('文档内容不可读，未作为依据', 1, now(), null, row.lastInsertRowid)
          }
          for (const { path, text } of documents) {
            const row = begin.run(id, 'read', path, '第 1 行起，工作台自动读取 · ' + version, started)
            end.run(text, 0, now(), null, row.lastInsertRowid)
          }
        }
      }
      if (mode === 'resume' || mode === 'fork') {
        const source = db.prepare('SELECT sessionFrom FROM runs WHERE id=?').get(id)
        await compact(source?.sessionFrom as string | null)
      }
      check()
      const { entries } = await execution.entries()
      const branch = SessionManager.inMemory(cwd, undefined, [opened.manager.getHeader()!, ...entries])
      const context = runContext(branch, work, prompt)
      const input = methodInput(method, execution.method)
      const prefix = input && 'prefix' in input ? input.prefix : ''
      const skill = input && 'name' in input ? input.name : undefined
      const expected = { text: prefix + context.prompt, skill }
      const markerId = await execution.append('switchboard.attempt', { id, ...context.receipt, ...input && { method: input } })
      const pending = db.prepare(`UPDATE runs SET promptDeliveryState='unknown' WHERE id=? AND status='running'
        AND promptDeliveryState='unsent'`).run(id)
      if (!pending.changes) throw Error('工作投递状态已变化，不能重复投递')
      await execution.prompt(expected, snapshot => {
        check()
        matchesInput = recordWorkInput(db, id, opened.manager.getSessionId(),
          { markerId, hash: context.receipt.hash, expected }, snapshot)
        confirmRequirements = received
      })
      await journal.reconcile(mcp.lookup, true)
      check()
      return execution.append('switchboard.run', id)
    })
    check()
    const branch = restored.getBranch()
    const endMarker = branch.at(-1)
    if (endMarker?.id !== leaf || endMarker.type !== 'custom' || endMarker.customType !== 'switchboard.run' ||
        endMarker.data !== id || !matchesInput?.(branch)) throw Error('本次工作输入或收束回执不符')
    const saved = db.prepare(`UPDATE runs SET sessionLeaf=? WHERE id=? AND sessionId=? AND status='running'
      AND promptDeliveryState='received' AND sessionLeaf IS NULL`).run(leaf, id, restored.getSessionId())
    if (!saved.changes) throw Error('工作收束状态已变化')
    return 'succeeded'
  } catch (error) {
    if (signal.aborted) return 'stopped'
    throw error
  } finally { await Promise.all([mcp.close(), business?.close(), images?.dispose()]) }
}
