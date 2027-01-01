import type { DatabaseSync } from 'node:sqlite'
import { Type, type Static } from 'typebox'

const text = Type.String({ pattern: '\\S' })
export const proofSchema = Type.Object({ taskId: Type.Integer(), runId: text, key: text, quote: text, reason: text })
interface Evidence { runId: string; quote: string; reason: string; reviewer: string; decision: number }
export interface RequirementReceipt { key: string; decision: number; proof?: Evidence }
export interface Requirement {
  key: string; sourceId: number; original: string; text: string; decision: number
  receipt?: string; proof?: Evidence; previous?: Evidence; stale: boolean
}

// Stable keys refer to the original goal (0) or an individual line of the original criteria.
// Neither a board post nor a child suggestion can replace one without an explicit decision.
export function requirements(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS requirement_changes (
    decision INTEGER PRIMARY KEY REFERENCES board, item TEXT NOT NULL, replacement TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS changes_by_item ON requirement_changes(item);
  CREATE TABLE IF NOT EXISTS requirement_links (
    taskId INTEGER NOT NULL REFERENCES tasks, sourceId INTEGER NOT NULL REFERENCES tasks, item TEXT NOT NULL,
    projectId INTEGER REFERENCES projects, PRIMARY KEY(taskId,item)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS requirement_receipts (
    runId TEXT NOT NULL REFERENCES runs, item TEXT NOT NULL, decision INTEGER NOT NULL, PRIMARY KEY(runId,item)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS receipts_by_item ON requirement_receipts(item,decision);
  CREATE TABLE IF NOT EXISTS requirement_proofs (
    id INTEGER PRIMARY KEY, runId TEXT NOT NULL REFERENCES runs, item TEXT NOT NULL, reviewerRun TEXT NOT NULL REFERENCES runs,
    quote TEXT NOT NULL, reason TEXT NOT NULL, FOREIGN KEY(runId,item) REFERENCES requirement_receipts(runId,item)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS proofs_by_item ON requirement_proofs(item);
  CREATE INDEX IF NOT EXISTS proofs_by_run ON requirement_proofs(runId,item);`)
  const source = db.prepare('SELECT id,goal,criteria,projectId FROM tasks WHERE id=?')
  const latest = db.prepare('SELECT * FROM requirement_changes WHERE item=? ORDER BY decision DESC LIMIT 1')
  const links = db.prepare(`SELECT s.*, l.item FROM requirement_links l JOIN tasks s ON s.id=l.sourceId
    JOIN tasks t ON t.id=l.taskId WHERE l.taskId=? AND t.projectId IS l.projectId AND s.projectId IS l.projectId`)
  const receipt = db.prepare(`SELECT r.id FROM requirement_receipts a JOIN runs r ON r.id=a.runId
    WHERE a.item=? AND a.decision=? AND r.taskId=? AND (r.parentRunId IS NULL OR r.assignment IS NOT NULL)
    ORDER BY r.rowid DESC LIMIT 1`)
  const delivered = db.prepare('SELECT 1 FROM deliveries WHERE taskId=? LIMIT 1')
  const reviewed = `FROM requirement_proofs p JOIN runs v ON v.id=p.reviewerRun
    AND (v.parentRunId IS NULL OR v.status='succeeded')`
  const proof = db.prepare(`SELECT p.runId,p.quote,p.reason,v.executor reviewer,a.decision ${reviewed}
    JOIN requirement_receipts a ON a.runId=p.runId AND a.item=p.item
    JOIN deliveries d ON d.id=p.runId
    WHERE p.item=? AND d.taskId=? AND d.rejectedAt IS NULL ORDER BY p.id DESC LIMIT 1`)
  function read(id: number): Requirement[] {
    const own = source.get(id)!
    const result: Requirement[] = []
    const hasDelivery = !!delivered.get(id)
    for (const row of [own, ...links.all(id)]) {
      const items = [String(row.goal), ...String(row.criteria).split(/\r?\n/)]
      for (const [index, original] of items.entries()) {
        const key = `${row.id}:${index}`
        if (!original.trim() || (row.item && row.item !== key)) continue
        const change = latest.get(key)
        const decision = Number(change?.decision ?? 0)
        const received = receipt.get(key, decision, id)
        const evidence = hasDelivery ? proof.get(key, id) as Evidence | undefined : undefined
        const verified = evidence?.decision === decision ? evidence : undefined
        result.push({ key, sourceId: Number(row.id), original, text: String(change?.replacement ?? original), decision,
          receipt: received ? String(received.id) : undefined, proof: verified,
          previous: verified ? undefined : evidence, stale: !verified && hasDelivery })
      }
    }
    return result
  }
  function current(id: number) {
    const items = read(id)
    const [goal, ...conditions] = items
    return { goal: goal.text, criteria: conditions.map(c => c.text).filter(Boolean).join('\n'), requirements: items }
  }
  function change(id: number, input: { key: string; decision: number; text: string }, question?: number) {
    const item = read(id).find(i => i.sourceId === id && i.key === input.key)
    if (question && item && item.text === input.text) return { decision: null }
    if (!item || input.decision !== item.decision) {
      if (question && item) throw Error(`要求 ${item.key} 已变为「${item.text || '已取消'}」，按原问题答复会替换为「${input.text}」。未更改要求或启动执行，请说明以哪项为准`)
      throw Error('原要求已变化，请刷新后核对')
    }
    if (typeof input.text !== 'string' || (!input.text.trim() && input.key === `${id}:0`)) throw Error('请填写工作目标或现行要求')
    const replacement = input.text.trim()
    const basis = question ? `答复问题 #${question} · ` : ''
    const note = `${basis}要求 ${input.key}：${item.text} → ${replacement || '明确取消此项要求'}`
    const { lastInsertRowid } = db.prepare(`INSERT INTO board(taskId,author,kind,text,createdAt) VALUES (?,'我','decision',?,?)`)
      .run(id, note, new Date().toISOString())
    db.prepare('INSERT INTO requirement_changes VALUES (?,?,?)').run(lastInsertRowid, item.key, replacement)
    return { decision: Number(lastInsertRowid) }
  }
  function share(from: number, to: number, keys?: string[]) {
    const available = read(from)
    for (const key of keys ?? []) {
      const item = available.find(i => i.key === key)
      if (!item) throw Error('请用 read_plan 核对可传递的要求编号')
      if (item.sourceId !== to) db.prepare('INSERT OR IGNORE INTO requirement_links VALUES (?,?,?,?)').run(to, item.sourceId, key, source.get(from)!.projectId)
    }
  }
  const record = db.prepare('INSERT OR IGNORE INTO requirement_receipts VALUES (?,?,?)')
  function received(run: string, items: Requirement[]) {
    for (const item of items) record.run(run, item.key, item.decision)
  }
  const obtained = db.prepare('SELECT 1 FROM requirement_receipts WHERE runId=? AND item=? AND decision=?')
  function verify(reviewerTask: number, reviewerRun: string, input: Static<typeof proofSchema>) {
    const { taskId, runId, key, quote, reason } = input
    const delivery = db.prepare(`SELECT d.output FROM deliveries d JOIN tasks t ON t.id=d.taskId
      JOIN runs v ON v.id=? JOIN tasks s ON s.id=v.taskId
      WHERE d.taskId=? AND d.id=? AND s.id=? AND t.projectId IS s.projectId AND d.rejectedAt IS NULL AND v.workRevision=s.workRevision AND s.closedAt IS NULL
        AND v.ownerChangeId IS (SELECT max(id) FROM team_changes WHERE taskId=s.id AND kind='transfer')
        AND ((v.parentRunId IS NULL AND t.parentTaskId=s.id) OR (s.id=t.id AND v.parentRunId=d.id AND v.sourceRunId=d.id))`)
      .get(reviewerRun, taskId, runId, reviewerTask)
    if (!delivery || !String(delivery.output).includes(quote)) throw Error('请摘录指定交付中的实际证据')
    const item = read(taskId).find(i => i.key === key)
    if (!item?.text || !obtained.get(runId, key, item.decision) ||
        ((reviewerTask === taskId || item.sourceId === reviewerTask) && !obtained.get(reviewerRun, key, item.decision))) {
      throw Error('这次执行未获得此版要求，请重新核对')
    }
    db.prepare('INSERT INTO requirement_proofs(runId,item,reviewerRun,quote,reason) VALUES (?,?,?,?,?)').run(runId, key, reviewerRun, quote, reason)
    return { taskId, key, runId }
  }
  const byRun = db.prepare(`SELECT a.item AS key,a.decision,p.quote,p.reason,v.executor AS reviewer
    FROM requirement_receipts a LEFT JOIN requirement_proofs p ON p.id=(
      SELECT p.id ${reviewed} WHERE p.runId=a.runId AND p.item=a.item ORDER BY p.id DESC LIMIT 1)
    LEFT JOIN runs v ON v.id=p.reviewerRun WHERE a.runId=?`)
  function receipts(runId: string): RequirementReceipt[] {
    return byRun.all(runId).map(({ key, decision, ...row }) => ({ key: String(key), decision: Number(decision),
      proof: row.quote ? { runId, decision, ...row } as Evidence : undefined }))
  }
  return { current, read, change, share, received, receipts, verify }
}
