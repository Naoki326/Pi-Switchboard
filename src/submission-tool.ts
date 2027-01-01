import type { DatabaseSync } from 'node:sqlite'
import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { WorkContext } from './run-context.ts'

const text = Type.String({ pattern: '\\S' })
export function submissionTool(db: DatabaseSync, id: string, work: WorkContext, tree: () => Promise<string | undefined>) {
  return defineTool({
    name: 'submit_delivery', label: '提交成果', executionMode: 'sequential',
    description: '提交本次明确选定的成果。report 是完整报告，有暂存作品或代码时为交付说明。evidence 写核对依据，缺口列入 gaps，只作阶段稿。答疑不要调用。换稿或改代码后须重新提交。',
    parameters: Type.Object({ report: text, evidence: text, gaps: Type.Optional(Type.Array(text)) }),
    async execute(_, { report, evidence, gaps = [] }) {
      work.submission = undefined
      const draft = db.prepare('SELECT attempt FROM artifact_drafts WHERE runId=?').get(id)
      work.submission = { report, evidence, gaps, tree: await tree(), draftAttempt: draft?.attempt as string | undefined }
      return { content: [{ type: 'text', text: '已记录本次提交，结束时核对原件。' }], details: undefined }
    },
  })
}
