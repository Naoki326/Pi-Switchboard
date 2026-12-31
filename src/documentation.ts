import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { Workspace } from './development.ts'
import type { BoardEntry, Revision } from './model.ts'

export const documentationGuide = `作为项目负责人，在确认决定和准备交付时都要判断：另一项未参与讨论的工作也要据此行动吗？
临时讨论、分工留在本工作。仅本次适用的决定按现行要求执行；同一决定也可影响项目规则。现行要求立即生效，不等文档集成。
先读副本中的现有依据，足够就沿用，不为留痕新建文档。按项目约定自行或委派修订：可复用概念进词表，稳定业务规则进领域文档，功能范围和验收条件进规格。只有存在真实备选、反转成本高且缺少背景容易误判的架构取舍才写 ADR，说明理由和代价。
区分提议和已接受的决定，黑板标签本身不能使项目规则生效。冲突时指出原文、差异和影响，不按时间覆盖；明确替代后保留旧记录，标明新旧关系。
只留必要背景和可共享出处，不复制私聊或整块黑板。交付前用 record_documentation 逐项记录跨工作决定的适用范围与实际依据。副本记录不代表最终交付已核实或项目已采用。
接手时核对黑板待落实项。委派前用 pending 留下未完成内容和下一步，交回后自行核对实际文件。委派失败、文档不可读或冲突未解决时更新缺口和下一步，不宣称已落实。`

const text = Type.String({ pattern: '\\S' })

async function evidence(workspace: Workspace, revision: Revision | null, path: string, excerpt: string) {
  const gap = (reason: string) => `- 待落实 ${path}（${reason}）。下一步：负责人核对文件与决定，补齐依据后重新记录。`
  if (!revision) return gap('副本快照失败')
  try {
    if (!await workspace.contains(revision.tree, path, excerpt)) return gap('文件缺失或摘录不符')
    // 同一文件可以同时含有未变的依据和本次新增的规则。
    const reused = !revision.files.includes(path) || await workspace.contains(revision.base, path, excerpt)
    return `- ${reused ? '沿用' : '修订'} ${path}：${excerpt}`
  } catch { return gap('无法读取副本或原始依据') }
}

export function documentationTool(workspace: Workspace, board: () => BoardEntry[], record: (note: string) => void) {
  return defineTool({
    name: 'record_documentation', label: '记录项目文档依据', executionMode: 'sequential',
    description: '把决定摘要 decision、适用范围 scope 和依据记入本工作黑板与交付。有关联的决定或答复时提供黑板编号 boardId。documents 列文档相对路径和必要原文，未落实部分用 pending 说明缺口和下一步。只核对当前副本，不写文件。',
    parameters: Type.Object({ boardId: Type.Optional(Type.Integer()), decision: text, scope: text,
      documents: Type.Optional(Type.Array(Type.Object({ path: text, excerpt: text }))),
      pending: Type.Optional(Type.Object({ gap: text, nextStep: text })) }),
    async execute(_, { boardId, decision, scope, documents = [], pending }) {
      if (!documents.length && !pending) throw Error('请列明文档依据或待落实项')
      if (boardId !== undefined && !board().some(e => e.id === boardId && (e.kind === 'decision' || e.answer))) {
        throw Error('请引用本工作明确的决定或已答复的问题')
      }
      const lines = [`决定${boardId === undefined ? '' : ` #${boardId}`}：${decision}`, `适用范围：${scope}`]
      const revision = documents.length ? await workspace.snapshot().catch(() => null) : null
      for (const { path, excerpt } of documents) lines.push(await evidence(workspace, revision, path, excerpt))
      if (pending) lines.push(`- 待落实：${pending.gap} 下一步：${pending.nextStep}`)
      const note = lines.join('\n')
      record(note)
      return { content: [{ type: 'text', text: note }], details: undefined }
    },
  })
}
