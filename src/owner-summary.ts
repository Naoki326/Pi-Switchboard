import type { OwnerView } from './owner-view.ts'

const coverage = { missing: '未接入，业务结果未知', partial: '部分覆盖，仅列可核记录', complete: '所报范围完整', conflict: '凭据冲突，相关结论待核' }
const short = (text: string, max = 36) => {
  const characters = Array.from(text.replace(/[\p{Cc}\p{Cf}]+/gu, ' '))
  return characters.slice(0, max).join('') + (characters.length > max ? '…' : '')
}
const stamp = (ms: number) => new Date(ms).toLocaleString('sv-SE', { hour12: false })
const versionOf = (d: { revision: string | null; runId: string | null }) => short(d.revision ?? d.runId ?? '版本不详', 16)

function contributions({ facts, receipts }: OwnerView) {
  const groups = new Map<string, Set<number>>()
  for (const e of receipts.current) {
    if (!e.group) continue
    const name = JSON.stringify([e.source, e.group])
    if (!groups.has(name)) groups.set(name, new Set())
    groups.get(name)!.add(e.taskId)
  }
  const actors = new Map<number | null, { name: string; tasks: Map<number, number> }>()
  for (const run of facts.runs) {
    if (run.status !== 'succeeded') continue
    const actor = actors.get(run.agentId) ?? { name: run.agentId === null ? '署名待核' : short(run.executor), tasks: new Map<number, number>() }
    actor.tasks.set(run.taskId, (actor.tasks.get(run.taskId) ?? 0) + 1)
    actors.set(run.agentId, actor)
  }
  const lines: string[] = []
  for (const [key, ids] of groups) {
    const [, name] = JSON.parse(key)
    const counts = []
    for (const [id, actor] of actors) {
      let n = 0
      for (const taskId of ids) n += actor.tasks.get(taskId) ?? 0
      if (n) counts.push(`${id === facts.ownerAgentId && id !== null ? '本人' : actor.name} ${n}`)
    }
    lines.push(`${name}（${ids.size} 条线）成功执行：${counts.join('，')}。`)
  }
  const personal = actors.get(facts.ownerAgentId)?.tasks
  if (personal && facts.ownerAgentId) lines.push(`本人分项：${[...personal].map(([id,n]) => `#${id} ${n}`).join('、')}。`)
  return lines
}

export function ownerSummary(view: OwnerView) {
  const { facts, receipts, native, window, period } = view
  const { taskId, counts, runs } = facts
  const { byStatus: s } = counts
  const top = runs.filter(r => r.taskId === taskId && r.mode === 'direct' && !r.parentRunId).length
  const history = runs.filter(r => r.mode === 'history').length
  const internal = runs.filter(r => r.mode === 'internal').length
  const current = native.deliveries.filter(d => d.currentCycle && d.status !== 'rejected' && d.hasEvidence)
  const missing = native.deliveries.filter(d => d.currentCycle && !d.hasEvidence).length
  const exceptions = receipts.current.filter(e => e.exception)
  const lines: [string, string][] = []
  const add = (section: string, text: string) => lines.push([section, text])
  add('范围', `#${taskId} ${short(facts.goal, 64)} · 负责人 ${facts.ownerAgentId === null ? '用户' : `成员 #${facts.ownerAgentId}`} · 周期 ${facts.cycle + 1} · 本级${native.phase}。截至 ${stamp(window.asOf)} ${window.zone}。`)
  add('执行', `按当前归组回看，关联执行 ${counts.total} 次，本级直接 ${top}，归入历史 ${history}，内部 ${internal}。成功 ${s.succeeded}，失败 ${s.failed}，停止 ${s.stopped}，中断 ${s.interrupted}，进行中 ${s.running}。本人署名成功 ${counts.selfSuccess} 次。次数不代表成果或亲自派发。`)
  const created = Date.parse(facts.createdAt)
  add('期间', `[${stamp(window.from)}, ${stamp(window.asOf)})，${created > window.from ? `仅自 ${stamp(created)} 建档起有记录${window.asOf - created < 72 * 3600000 ? '，不足三天' : ''}，` : ''}结束的执行中成功 ${period.succeeded}（本人 ${period.selfSuccess}），失败 ${period.failed}，中断 ${period.interrupted}，停止 ${period.stopped}。${period.undated ? `另有 ${period.undated} 次缺时间。` : ''}`)
  add('业务', `业务凭据${coverage[receipts.coverage]}。当前例外 ${receipts.coverage === 'missing' ? '未知' : exceptions.length}。没有统一分母，不报整体百分比。`)
  add('后续', `工作台等待 ${native.waiting.length} 项，${native.next.length ? `已登记安排 ${native.next.length} 项` : '尚无已登记安排'}。${exceptions.length ? '例外只影响所列范围，不能推断全局暂停。建议先核对异常凭据，不据此重发。' : ''}`)
  const accepted = native.acceptances.filter(a => a.status === 'accepted' && a.taskId === taskId)
  const released = native.releases.filter(r => r.taskId === taskId && r.status === 'succeeded' && !r.rollbackId)
  add('交付', `各项本周期有交件依据 ${current.length} 份，含阶段成果 ${current.filter(d => d.status === 'stage').length} 份${missing ? '；另有记录缺交件材料，不能据此确认交付' : ''}；本级采用 ${native.adoptions.length} 项。${accepted.length ? `本级已验收 ${versionOf(accepted.at(-1)!)}` : '本级本周期未见验收记录'}。${released.length ? `历史上线 ${versionOf(released.at(-1)!)}，不代表当前服务` : '本级未见上线凭据'}。`)
  const byBatch = Map.groupBy(receipts.current.filter(e => e.batch), e => JSON.stringify([e.source, e.kind, e.revision]))
  for (const group of receipts.groups) {
    const { kind, revision, source, statuses, capacity, through, last } = group
    const result = statuses.map(item => `${item.status} ${item.count}${capacity !== undefined ? `/${capacity}` : ''}`).join('、')
    const extent = group.conflict ? '范围冲突' : through !== undefined ? `连续至 ${through}` : group.incompleteChain ? '连续范围未核实' : capacity === undefined ? '总量未核实' : ''
    add('业务', `${kind} ${result || '未见结果'}${extent ? `，${extent}` : ''}（${source} ${revision}${last ? `，末笔 ${short(last.ref)}` : ''}）。`)
    for (const status of statuses) {
      if (!status.exceptions.length) continue
      const items = status.exceptions.map(e => `${short(e.objectId)}${e.successfulAttempts ? `（执行成功 ${e.successfulAttempts} 次）` : ''}`)
      add('异常', `${kind} ${status.status} ${items.length} 项：${items.slice(0,20).join('、')}${items.length > 20 ? '，仅列前 20 项' : ''}。`)
    }
    const batches = byBatch.get(JSON.stringify([source, kind, revision]))
    const recent = batches?.at(-1)
    if (recent?.batch && batches) {
      const batch = batches.filter(e => e.batch === recent.batch)
      add('异常', `该类最近记录所在批次 ${short(recent.batch)}：${[...Map.groupBy(batch,e => e.status)].map(([k,v]) => `${k} ${v.length}`).join('，')}。`)
    }
  }
  const latest = receipts.current.findLast(e => !e.exception && e.start === undefined && e.capacity === undefined)
  if (latest) add('期间', `最后可核业务产出 ${stamp(latest.at)}，${latest.kind} ${latest.status}，${short(latest.ref)}。`)
  if (receipts.heads.length) add('期间', `期间业务变动 ${receipts.changes.length} 条，含撤回 ${receipts.changes.filter(e => e.withdrawn).length} 条。`)
  for (const step of native.waiting) add('阻塞', `#${step.taskId} ${short(step.text, 80)}（${short(step.ref)}）。`)
  for (const step of native.next) add('后续', `#${step.taskId} ${short(step.text, 80)}（${short(step.ref)}）。`)
  for (const d of native.adoptions) add('交付', `${d.reviewerRunId ? short(d.actor ?? '署名待核') : '用户'} ${d.status === 'part' ? '部分' : '全部'}采用 #${d.childTaskId} 的 ${versionOf(d)}（${d.ref}）。`)
  const states = { running: '进行中', failed: '失败', succeeded: '成功', stopped: '停止', interrupted: '中断' }
  const handbacks = runs.filter(r => r.handback)
  if (handbacks.length) {
    add('分工', `分工或内部交回作品 ${handbacks.length} 份，不是整项交付。最近：${handbacks.slice(-3).map(r => `#${r.taskId} ${short(r.executor)} ${short(r.handback!, 16)}`).join('，')}。`)
  }
  const assigned = runs.filter(r => r.delegatedByAgentId !== null)
  if (assigned.length) {
    add('分工', `原生分工 ${assigned.length} 次（已计入执行），只列最近记录，不代表业务完成。`)
    for (const r of assigned.slice(-4).reverse()) add('分工', `#${r.taskId} 成员 #${r.delegatedByAgentId} 安排 ${short(r.executor)}，执行${states[r.status]}（${short(r.runId, 16)}）。`)
  }
  for (const r of runs.filter(r => r.origin).slice(-2)) add('分工', `#${r.taskId} ${short(r.origin!)} · ${short(r.executor)} 执行${states[r.status]}（内部 #${r.internalSeq}，非原生分工）。`)
  for (const r of runs.filter(r => r.retryOf).slice(-2)) add('执行', `#${r.taskId} ${short(r.executor)} 重试 ${short(r.retryOf!, 16)} → ${short(r.runId, 16)}，执行${states[r.status]}。`)
  for (const line of contributions(view)) add('分工', line)
  if (current.length > 3) add('交付', `按交回时间仅列最近 3/${current.length} 份。`)
  for (const d of current.slice(0, 3)) add('交付', `#${d.taskId} ${short(d.executor)} 交回 ${versionOf(d)}${d.status === 'stage' ? '（阶段成果）' : ''}。`)
  const sections: [string,string][] = []
  let used = 0
  for (const line of lines) {
    const size = Buffer.byteLength(JSON.stringify(line)) + 1
    if (used + size > 3880) continue
    sections.push(line)
    used += size
  }
  const footer = `依据：工作台记录与登记来源 · ${view.version.slice(0, 12)}。列出 ${sections.length}/${lines.length} 条摘要${sections.length < lines.length ? '，部分明细受字节限制省略' : ''}。`
  const text = JSON.stringify({ sections, footer })
  return { sections, footer, text }
}
