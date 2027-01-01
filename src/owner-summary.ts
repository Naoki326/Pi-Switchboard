import type { OwnerView } from './owner-view.ts'

const coverage = { missing: '未接入，仍可核对黑板和交回材料', partial: '部分覆盖，仅列可核记录', complete: '所报范围完整', conflict: '凭据冲突，相关结论待核' }
const short = (text: string, max = 36) => {
  const characters = Array.from(text.replace(/[\p{Cc}\p{Cf}]+/gu, ' '))
  return characters.slice(0, max).join('') + (characters.length > max ? '…' : '')
}
const stamp = (ms: number) => new Date(ms).toLocaleString('sv-SE', { hour12: false })
const versionOf = (d: { revision: string | null; runId: string | null }) => short(d.revision ?? d.runId ?? '版本不详', 16)

function contributions({ facts, receipts }: OwnerView) {
  type Group = {
    name: string
    source: string
    revision: string
    tasks: Set<number>
    actors: Map<number | null, { name: string; count: number }>
  }
  const groups = new Map<string, Group>()
  const byTask = new Map<number, Set<Group>>()
  const byRun = new Map<string, Set<Group>>()
  for (const e of receipts.current) {
    if (e.runId && !byRun.has(e.runId)) byRun.set(e.runId, new Set())
    if (!e.group) continue
    const key = JSON.stringify([e.source, e.revision, e.group])
    let group = groups.get(key)
    if (!group) {
      group = { name: e.group, source: e.source, revision: e.revision, tasks: new Set(), actors: new Map() }
      groups.set(key, group)
    }
    group.tasks.add(e.taskId)
    if (!byTask.has(e.taskId)) byTask.set(e.taskId, new Set())
    byTask.get(e.taskId)!.add(group)
    if (e.runId) byRun.get(e.runId)!.add(group)
  }
  const personal = new Map<number, number>()
  for (const run of facts.runs) {
    if (run.status !== 'succeeded') continue
    const self = run.agentId !== null && run.agentId === facts.ownerAgentId
    if (self) personal.set(run.taskId, (personal.get(run.taskId) ?? 0) + 1)
    // Only runs without a receipt can inherit a line's sole group.
    const candidates = byRun.get(run.runId) ?? byTask.get(run.taskId)
    if (candidates?.size !== 1) continue
    const [group] = candidates
    const actor = group.actors.get(run.agentId)
    if (actor) actor.count++
    else {
      const name = self ? '本人' : run.agentId === null ? '署名待核' : short(run.executor)
      group.actors.set(run.agentId, { name, count: 1 })
    }
  }
  const lines: string[] = []
  const byName = Map.groupBy(groups.values(), group => group.name)
  for (const { name, source, revision, tasks, actors } of groups.values()) {
    if (!actors.size) continue
    const prefix = byName.get(name)!.length > 1 ? `${source} ${revision} · ` : ''
    const counts = [...actors.values()].map(actor => `${actor.name} ${actor.count}`)
    lines.push(`${prefix}${name}（${tasks.size} 条线）成功执行：${counts.join('，')}。`)
  }
  if (personal.size) lines.push(`本人分项：${[...personal].map(([id,n]) => `#${id} ${n}`).join('、')}。`)
  return lines
}

export function ownerSummary(view: OwnerView, responsible = view.facts.ownerAgentId) {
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
  add('范围', `#${taskId} ${short(facts.goal, 64)} · 负责人 ${responsible === null ? '用户' : `成员 #${responsible}`} · 工作修订 ${facts.workRevision} · 本级${native.phase}。截至 ${stamp(window.asOf)} ${window.zone}。`)
  const tasks = new Map(facts.tasks.map(t => [t.id, t]))
  for (const row of native.records.toSorted((a,b) => a.at.localeCompare(b.at))) {
    const task = tasks.get(row.taskId)!
    const source = row.ref.startsWith('board:') ? '黑板' + row.ref.slice(6) : '执行回报'
    add('材料', `#${task.id} ${short(task.goal, 40)} · ${stamp(Date.parse(row.at))} ${source} ${row.author === '我' ? '用户' : short(row.author)}：${row.text}`)
  }
  for (const [id, work] of Map.groupBy(runs.filter(r => r.status === 'succeeded'), r => r.agentId)) {
    const ids = [...new Set(work.map(r => r.taskId))]
    const self = id !== null && id === facts.ownerAgentId
    add('署名', `${short(work.at(-1)!.executor)}${self ? '（本人）' : ''} 执行过 #${ids.slice(0, 20).join('、#')}${ids.length > 20 ? '…' : ''}，署名成功执行 ${work.length} 次（不等于交件数）。`)
  }
  add('执行', `按当前归组回看，关联执行 ${counts.total} 次，本级直接 ${top}，归入历史 ${history}，内部 ${internal}。成功 ${s.succeeded}，失败 ${s.failed}，停止 ${s.stopped}，中断 ${s.interrupted}，进行中 ${s.running}。本人署名成功 ${counts.selfSuccess} 次。次数不代表成果或亲自派发。`)
  const created = Date.parse(facts.createdAt)
  add('期间', `[${stamp(window.from)}, ${stamp(window.asOf)})，${created > window.from ? `仅自 ${stamp(created)} 建档起有记录${window.asOf - created < 72 * 3600000 ? '，不足三天' : ''}，` : ''}结束的执行中成功 ${period.succeeded}（本人 ${period.selfSuccess}），失败 ${period.failed}，中断 ${period.interrupted}，停止 ${period.stopped}。${period.undated ? `另有 ${period.undated} 次缺时间。` : ''}`)
  add('业务', `业务凭据${coverage[receipts.coverage]}。当前例外 ${receipts.coverage === 'missing' ? '未知' : exceptions.length}。没有统一分母，不报整体百分比。`)
  add('后续', `工作台等待 ${native.waiting.length} 项，${native.next.length ? `已登记安排 ${native.next.length} 项` : '尚无已登记安排'}。${exceptions.length ? '例外只影响所列范围，不能推断全局暂停。建议先核对异常凭据，不据此重发。' : ''}`)
  const accepted = native.acceptances.filter(a => a.status === 'accepted' && a.taskId === taskId)
  const released = native.releases.filter(r => r.taskId === taskId && r.status === 'succeeded' && !r.rollbackId)
  add('执行', `按现行工作修订有交件依据 ${current.length} 份，含阶段成果 ${current.filter(d => d.status === 'stage').length} 份${missing ? '；另有记录缺交件材料，不能据此确认交付' : ''}。`)
  add('交付', `本级采用 ${native.adoptions.length} 项。${accepted.length ? `本级已验收 ${versionOf(accepted.at(-1)!)}` : '未记录人工验收，不据此推断完成'}。${released.length ? `历史上线 ${versionOf(released.at(-1)!)}，不代表当前服务` : '本级未见上线凭据'}。`)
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
  const latestDelivery = new Map<number, (typeof current)[number]>()
  const byRun = new Map(current.map(d => [d.runId, d]))
  for (const d of current) if (!latestDelivery.has(d.taskId)) latestDelivery.set(d.taskId, d)
  const adopted = new Set(native.adoptions.map(a => a.runId))
  for (const d of native.adoptions) {
    const chosen = byRun.get(d.runId)
    const last = latestDelivery.get(d.childTaskId)
    const version = chosen && last?.at && chosen.at && last.at > chosen.at
      ? `旧版 · ${short(chosen.executor)}；最新交回 ${versionOf(last)}` : ''
    add('交付', `${d.reviewerRunId ? short(d.actor ?? '署名待核') : '用户'} ${d.status === 'part' ? '部分' : '全部'}采用 #${d.childTaskId} 的 ${versionOf(d)}（${d.ref}）${version}。`)
  }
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
  if (current.length > 3) add('交付', '仅列最近三份交件。')
  for (const d of current.slice(0, 3)) {
    const last = latestDelivery.get(d.taskId)
    const age = !last?.at || !d.at ? '日期不详' : last.at > d.at ? '旧版' : '最新交件'
    const choice = d.taskId === facts.taskId ? '' : `（${age}，${adopted.has(d.runId) ? '父项已采用' : '未见父项采用'}）`
    add('交付', `#${d.taskId} ${short(d.executor)} 交回 ${versionOf(d)}${d.status === 'stage' ? '（阶段成果）' : ''}${choice}。`)
  }
  const sections: [string,string][] = []
  const priority = ['范围','业务','异常','阻塞','后续','材料','署名','交付','执行','期间','分工']
  lines.sort(([a],[b]) => priority.indexOf(a) - priority.indexOf(b))
  let used = 0
  for (const line of lines) {
    const size = Buffer.byteLength(JSON.stringify(line)) + 1
    if (used + size > 3880) continue
    sections.push(line)
    used += size
  }
  const footer = `依据：工作台记录与登记来源 · ${view.version.slice(0, 12)}。列出 ${sections.length}/${lines.length} 条摘要${sections.length < lines.length ? '，部分明细受字节限制省略' : ''}。`
  const text = JSON.stringify({ sections, footer })
  const details = new Set(['执行','期间','分工'])
  const focus = sections.filter(([key]) => !details.has(key))
  const brief = JSON.stringify({ sections: focus, 运行中: s.running, footer: view.version.slice(0, 12) })
  return { sections, footer, text, brief }
}
