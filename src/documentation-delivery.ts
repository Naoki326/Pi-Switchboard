import type { DatabaseSync } from 'node:sqlite'
import type { Workspace } from './development.ts'
import type { ChildReview, OverallCheck, Revision } from './model.ts'
import { decisionHeading, describeDocuments, type Documentation } from './documentation.ts'

type Basis = { checks: OverallCheck[]; reviews: ChildReview[] }

function sameDecision(item: Documentation, next: Documentation) {
  return next.scope === item.scope && (item.boardId !== undefined
    ? next.boardId === item.boardId : next.decision === item.decision)
}

// A pending note describes the remaining work at that step, not an extra
// requirement. Keep every cited excerpt for verification against the final tree.
function handback(records: Documentation[]) {
  const items: Documentation[] = []
  for (const record of records) {
    const previous = items.find(item => sameDecision(item, record))
    if (!previous) items.push({ ...record, documents: [...record.documents] })
    else {
      previous.pending = record.pending
      for (const doc of record.documents) {
        if (!previous.documents.some(d => d.path === doc.path && d.excerpt === doc.excerpt)) previous.documents.push(doc)
      }
    }
  }
  return items
}

export function deliveryDocumentation(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS delivery_documentation (
    runId TEXT PRIMARY KEY REFERENCES runs, items TEXT NOT NULL, gaps INTEGER NOT NULL
  ) STRICT`)
  function read(taskId: number, runId: string, cwd: string): Documentation[] {
    const row = db.prepare(`SELECT g.items FROM delivery_documentation g JOIN runs r ON r.id=g.runId
      JOIN delivery_submissions s ON s.runId=g.runId WHERE r.taskId=? AND r.id=? AND r.cwd=?`).get(taskId, runId, cwd)
    return row ? JSON.parse(String(row.items)) : []
  }
  const replaced = db.prepare(`SELECT 1 FROM requirement_changes a JOIN requirement_changes b ON b.item=a.item
    WHERE a.decision=? AND b.decision>a.decision`)
  function continued(taskId: number, selected: string, cwd: string, current: Documentation[]) {
    const prior = read(taskId, selected, cwd).filter(item => {
      if (item.boardId && replaced.get(item.boardId)) return false
      return !current.some(next => sameDecision(item, next))
    })
    return [...prior, ...current]
  }
  function save(runId: string, { items, gaps }: { items: Documentation[]; gaps: string[] }) {
    db.prepare('INSERT INTO delivery_documentation VALUES (?,?,?)').run(runId, JSON.stringify(items), gaps.length)
  }

  async function verify(workspace: Workspace, revision: Revision, cwd: string, records: Documentation[], basis?: Basis) {
    const items = handback(records)
    const notes = [], gaps = []
    for (const item of items) {
      const result = await describeDocuments(workspace, revision, decisionHeading(item), item)
      notes.push(result.note)
      gaps.push(...result.gaps)
    }
    if (basis) {
      const groups = basis.checks.map(({ requirement, documents }) => ({ heading: `要求：${requirement}`, documents }))
      // 只跟随固定复核选中的文件。父任务另列同一文件的摘录也不能冲掉子交付中的决定。
      for (const r of basis.reviews) {
        if (!r.paths.length) continue
        for (const item of read(r.childTaskId, r.runId, cwd)) {
          const documents = item.documents.filter(d => r.paths.includes(d.path)).map(({ path, excerpt }) => ({ path, excerpt }))
          if (!documents.length) continue
          // 子交付提供待核对原文，不替父任务填写复核结论。
          basis.checks.push({ requirementId: r.requirementId, requirement: r.requirement, documents })
          groups.push({ heading: `要求：${r.requirement}\n子任务 #${r.childTaskId} 已交回 ${r.revision}\n${decisionHeading(item)}`, documents })
        }
      }
      for (const { heading, documents } of groups) {
        if (!documents?.length) continue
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
  return { verify, save, continued }
}
