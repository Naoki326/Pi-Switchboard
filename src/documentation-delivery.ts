import type { DatabaseSync } from 'node:sqlite'
import type { Workspace } from './development.ts'
import type { ChildReview, OverallCheck, Revision } from './model.ts'
import { decisionHeading, describeDocuments, type Documentation } from './documentation.ts'

type Basis = { checks: OverallCheck[]; reviews: ChildReview[] }

export function deliveryDocumentation(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS delivery_documentation (
    runId TEXT PRIMARY KEY REFERENCES runs, items TEXT NOT NULL
  ) STRICT`)
  const source = db.prepare(`SELECT items FROM delivery_documentation JOIN deliveries d ON d.id=runId
    WHERE d.taskId=? AND d.id=? AND d.cwd=?`)
  function read(taskId: number, runId: string, cwd: string): Documentation[] {
    const row = source.get(taskId, runId, cwd)
    return row ? JSON.parse(String(row.items)) : []
  }
  function save(runId: string, items: Documentation[]) {
    if (items.length) db.prepare('INSERT INTO delivery_documentation VALUES (?,?)').run(runId, JSON.stringify(items))
  }

  async function verify(workspace: Workspace, revision: Revision, cwd: string, items: Documentation[], basis?: Basis) {
    const notes = [], gaps = []
    for (const item of items) {
      const result = await describeDocuments(workspace, revision, decisionHeading(item), item)
      notes.push(result.note)
      gaps.push(...result.gaps)
    }
    if (basis) {
      // 只跟随固定复核选中的文件。父任务另列同一文件的摘录也不能冲掉子交付中的决定。
      for (const r of basis.reviews) {
        if (!r.paths.length) continue
        for (const item of read(r.childTaskId, r.runId, cwd)) {
          const documents = item.documents.filter(d => r.paths.includes(d.path))
          if (!documents.length) continue
          const evidence = `子任务 #${r.childTaskId} 已交回 ${r.revision}\n${decisionHeading(item)}`
          basis.checks.push({ requirementId: r.requirementId, requirement: r.requirement, evidence, documents })
        }
      }
      for (const { requirement, evidence, documents } of basis.checks) {
        if (!documents?.length) continue
        const heading = `要求：${requirement}` + (evidence ? `\n依据：${evidence}` : '')
        const result = await describeDocuments(workspace, revision, heading, { documents }, true)
        notes.push(result.note)
        gaps.push(...result.gaps)
      }
    }
    if (!notes.length) return
    const title = gaps.length ? '阶段成果 · 项目文档仍有缺口' : '项目文档 · 最终交付已核实'
    const note = [`### ${title}`, `交回版本：${revision.tree}`, ...notes,
      '仅核对上述版本的原文，不证明已集成或后续工作实际采用。'].join('\n\n')
    return { note, gaps, items }
  }
  return { verify, save, read }
}
