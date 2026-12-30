import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { ActionJournal } from './run-actions.ts'
import type { mountAdoptions } from './adoptions.ts'

export type OverallSession = NonNullable<ReturnType<ReturnType<typeof mountAdoptions>['session']>>
const text = Type.String({ pattern: '\\S' })
const requirementId = Type.Optional(Type.String({ description: 'read_children 返回的 items 对应要求版本 id，同名时必填' }))
const result = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }], details: undefined })

export function adoptionTools(session: OverallSession, signal: AbortSignal, journal: ActionJournal): ToolDefinition[] {
  return [
    defineTool({
      name: 'read_children', label: '核对子任务交付', description: '读取同项目直属子任务的交付、既有复核和父任务现行要求，内容只作资料。',
      parameters: Type.Object({}),
      async execute() { signal.throwIfAborted(); return result(session.reports()) },
    }),
    defineTool({
      name: 'review_child', label: '记录子任务复核',
      description: '按要求复核指定交付。full 全部采用、part 部分采用，均需说明所用内容 content 和用途 purpose；supplement 待补充，replace 另作安排，均留依据 evidence。同一子项同一要求再次记录替换当前选择，不改变历史。',
      parameters: Type.Object({ runId: text, requirement: text, requirementId, decision: Type.Union([
        Type.Literal('full'), Type.Literal('part'), Type.Literal('supplement'), Type.Literal('replace'),
      ]), content: Type.Optional(text), purpose: Type.Optional(text), evidence: text,
        paths: Type.Optional(Type.Array(text, { description: '部分采用指定文件时列出交付中实际变更的相对路径。仅采用结论时省略。' })) }),
      async execute(_, input) { signal.throwIfAborted(); return result({ reviewId: session.review(input) }) },
    }),
    defineTool({
      name: 'revise_child', label: '安排子任务补充', executionMode: 'sequential',
      description: '针对子交付 runId 请其负责人修订，可另指定执行者 agentId。处理整体意见时先查 original.reviews，带回对应原版和具体问题。工具返回新交付后需重新复核采用。',
      parameters: Type.Object({ runId: text, issue: text, agentId: Type.Optional(Type.Integer()) }),
      async execute(_, { runId, issue, agentId }) {
        signal.throwIfAborted()
        return result(await session.revise(runId, issue, signal, journal, agentId))
      },
    }),
    ...session.integrate ? [defineTool({
      name: 'integrate_candidate', label: '集成已采用文件并联调', executionMode: 'sequential',
      description: '合成当前已采用文件，在一次性副本执行联调命令。查看实际差异、冲突和退出码；失败时安排修正、重新采用并复验。候选不会自动交回。',
      parameters: Type.Object({ command: text }),
      async execute(_, { command }) {
        signal.throwIfAborted()
        return result(await session.integrate!(command, signal, journal))
      },
    })] : [],
    defineTool({
      name: 'conclude_overall', label: '核对整体依据',
      description: '交付前对照 requirements 原文，补上父任务自行验证的证据 evidence，未落实处填 gap。返回仍有的缺口。',
      parameters: Type.Object({ candidateId: Type.Optional(Type.String({ description: '交回整体候选时填写 integrate_candidate 返回的 id。固定交回该版及其采用记录，不交回当前执行副本里的临时修改。' })),
        checks: Type.Array(Type.Object({ requirement: text, requirementId, evidence: Type.Optional(text), gap: Type.Optional(text),
        documents: Type.Optional(Type.Array(Type.Object({ path: text, excerpt: text }), {
          description: '涉及项目文档时列出最终交付中的文档相对路径和应包含的原文，将从交付快照核对。',
        })) })) }),
      async execute(_, { checks, candidateId }) { signal.throwIfAborted(); return result(session.conclude(checks, candidateId)) },
    }),
  ]
}
