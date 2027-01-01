import type { DatabaseSync } from 'node:sqlite'
import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { FeedbackCheck, FeedbackWork } from './feedback.ts'

const prepared = () => ({ content: [{ type: 'text' as const, text: '已准备，执行成功结束后提交。' }], details: undefined })

export function feedbackTool(db: DatabaseSync, work: FeedbackWork, snapshot?: () => Promise<{ tree: string }>) {
  return defineTool({
    name: 'deliver_feedback', label: '交回意见报告', executionMode: 'sequential',
    description: '交回正式意见的修改（revision：以最终代码快照为准）、完整修订稿（report：原版有独立作品时先用 prepare_artifact 暂存完整新稿，artifact 仅为交付说明，换稿后须再次交回；旧报告用 artifact 提供全文）或维持原状报告（unchanged：impact、recommendation）。接续时若只需核实并交回已有阶段修改，用 revision 并写明核实依据 evidence。多项时用 items 一次交回各项，item 为原意见编号，从 1 起。verified 写验证依据，modified 仅修改未验证，blocked 写阻塞及 next，unchanged 写依据、impact 和 recommendation。',
    parameters: Type.Object({ kind: Type.Enum(['revision', 'report', 'unchanged']), evidence: Type.String(),
      artifact: Type.Optional(Type.String()), impact: Type.Optional(Type.String()), recommendation: Type.Optional(Type.String()),
      items: Type.Optional(Type.Array(Type.Object({ item: Type.Integer(), status: Type.Enum(['verified', 'modified', 'blocked', 'unchanged']),
        evidence: Type.String(), next: Type.Optional(Type.String()), impact: Type.Optional(Type.String()), recommendation: Type.Optional(Type.String()) }))) }),
    async execute(_, { kind, evidence, artifact, impact, recommendation, items }) {
      if (!evidence.trim()) throw Error('请给出核查依据')
      const results = work.items?.slice()
      const seen = new Set<number>()
      for (const { item, status, evidence, next, impact, recommendation } of items ?? []) {
        if (!results?.[item - 1] || seen.has(item)) throw Error('请按原意见编号逐项交回，不要重复')
        seen.add(item)
        if (!evidence.trim()) throw Error(`请给出第 ${item} 项的依据`)
        const result = { issue: results[item - 1].issue, runId: work.runId, evidence }
        if (status === 'unchanged') {
          if (!impact?.trim() || !recommendation?.trim()) throw Error(`请补全第 ${item} 项的影响和建议`)
          results[item - 1] = { ...result, status, impact, recommendation }
        } else {
          if (status === 'blocked' && !next?.trim()) throw Error(`请说明第 ${item} 项的下一步`)
          results[item - 1] = { ...result, status, next }
        }
      }
      if (kind === 'report') {
        const row = db.prepare('SELECT attempt,digest FROM artifact_drafts WHERE runId=?').get(work.runId)
        const draft = row?.digest ? { attempt: String(row.attempt), digest: String(row.digest) } : undefined
        if (work.originalArtifact) {
          if (!draft || draft.digest === work.originalArtifact.digest) throw Error('请先用 prepare_artifact 暂存不同于所读原稿的完整修订作品')
        } else if (!artifact?.trim() || artifact.trim() === work.original.trim()) throw Error('请交回实际修订后的完整成果')
        work.report = { response: { kind, evidence }, output: artifact, draft }
      } else if (kind === 'unchanged') {
        if (!impact?.trim() || !recommendation?.trim()) throw Error('请补全影响和建议')
        work.report = { response: { kind, evidence, impact, recommendation }, output: `## 维持原状报告（未改代码）\n\n核查依据：${evidence}\n\n影响：${impact}\n\n建议：${recommendation}` }
      } else work.report = undefined
      work.submittedTree = kind === 'revision' ? (await snapshot?.())?.tree : undefined
      work.checkpointEvidence = kind === 'revision' ? evidence : undefined
      work.items = results
      return prepared()
    },
  })
}

export function feedbackCheckTool(check: FeedbackCheck) {
  return defineTool({
    name: 'verify_feedback', label: '负责人核对意见成果',
    description: '对照指定原版和正式意见核对成员交回的成果。matches 表示是否回应，evidence 填核对依据或缺口。不是用户验收。',
    parameters: Type.Object({ matches: Type.Boolean(), evidence: Type.String() }),
    async execute(_, { matches, evidence }) {
      if (!evidence.trim()) throw Error('请给出核对依据或缺口')
      check.result = { matches, evidence }
      return prepared()
    },
  })
}
