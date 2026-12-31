import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { FeedbackCheck, FeedbackWork } from './feedback.ts'

const prepared = () => ({ content: [{ type: 'text' as const, text: '已准备，执行成功结束后提交。' }], details: undefined })

export function feedbackTool(work: FeedbackWork) {
  return defineTool({
    name: 'deliver_feedback', label: '交回意见报告',
    description: '正式意见：核对后交回完整修订成果（report：artifact 和 evidence），或维持原状报告（unchanged：evidence、impact 和 recommendation）。本次代码修改按最终快照交回。接续时若只需核实并交回已有阶段修改，用 revision 并写明核实依据 evidence。仅解释不会交付。',
    parameters: Type.Object({ kind: Type.Enum(['report', 'unchanged', 'revision']), evidence: Type.String(),
      artifact: Type.Optional(Type.String()), impact: Type.Optional(Type.String()), recommendation: Type.Optional(Type.String()) }),
    async execute(_, { kind, evidence, artifact, impact, recommendation }) {
      if (!evidence.trim()) throw Error('请给出核查依据')
      if (kind === 'revision') {
        work.checkpointEvidence = evidence
        return prepared()
      }
      if (kind === 'report') {
        if (!artifact?.trim() || artifact.trim() === work.original.trim()) throw Error('请交回实际修订后的完整成果')
        work.report = { response: { kind, evidence }, output: artifact }
      } else {
        if (!impact?.trim() || !recommendation?.trim()) throw Error('请补全影响和建议')
        work.report = { response: { kind, evidence, impact, recommendation }, output: `## 维持原状报告（未改代码）\n\n核查依据：${evidence}\n\n影响：${impact}\n\n建议：${recommendation}` }
      }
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
