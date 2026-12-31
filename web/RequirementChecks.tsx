import type { RunSummary, Task } from '../src/model.ts'
import { checkStatus, requirementChecks, type RequirementCheck } from '../src/requirement-checks.ts'

export function Checks({ title, checks }: { title: string; checks: RequirementCheck[] }) {
  if (!checks.length) return null
  return <section className="task-family" aria-label={title}>
    <h3>{title}</h3>
    {checks.map(c => <p key={c.key}>
      {c.text} · {checkStatus(c)}<br />
      <small>要求 {c.key} · {c.decision ? `决定 #${c.decision}` : '原始交代'}</small>
      {c.proof && <><br />{c.proof.reviewer} 复核：{c.proof.reason} · 「{c.proof.quote}」</>}
      {c.previous && <><br />旧版依据（不证明新要求）：{c.previous.reviewer} · {c.previous.reason} · 「{c.previous.quote}」</>}
    </p>)}
  </section>
}

export function RunChecks({ task, run, delivery = true }: { task: Task; run: RunSummary; delivery?: boolean }) {
  return <Checks title={delivery ? '本次交付核对' : '本次执行核对'}
    checks={requirementChecks(task.requirements ?? [], run.requirementReceipts ?? [])} />
}
