import { useState } from 'react'
import type { Desk, Task } from '../src/model.ts'
import { isAdopted, sameRequirements } from '../src/adoption-state.ts'
import { api } from './forms.tsx'
import { time } from './work.ts'

export function Candidates({ task, desk, refresh }: { task: Task; desk: Desk; refresh: () => Promise<void> }) {
  const [selected, select] = useState(task.candidates?.[0]?.id)
  const [diff, setDiff] = useState<{ id: string; patch: string }>()
  const [busy, saving] = useState(false)
  const [error, fail] = useState('')
  const versions = task.candidates ?? []
  const current = versions.find(c => c.id === selected) ?? versions[0]
  if (current && current.id !== selected) select(current.id)
  const { reviews, items, reviewIds } = task.overall!
  const chosen = reviews.filter(r => reviewIds.includes(r.id) && isAdopted(r) && r.paths.length)
  const included = current?.tree ? current.inputs.flatMap(i => i.reviewIds) : []
  const missing = chosen.filter(r => !included.includes(r.id))
  const path = `/tasks/${task.id}/candidates`
  async function integrate(command: FormDataEntryValue | null) {
    saving(true)
    fail('')
    try {
      const candidate = await api(path, { command })
      await refresh()
      select(candidate.id)
    } catch (e) { fail(String(e)) } finally { saving(false) }
  }
  async function deliver(agentId: number) {
    saving(true)
    fail('')
    try {
      const owner = task.teamChanges.findLast(c => c.kind === 'transfer')
      const { id } = await api(`/tasks/${task.id}/runs`, { agentId, requestId: crypto.randomUUID(), candidateId: current.id,
        transferId: owner?.agentId === agentId ? owner.id : undefined, autonomous: false })
      await refresh()
      location.hash = `desk/${task.id}/${id}`
    } catch (e) { fail(String(e)) } finally { saving(false) }
  }
  if (!versions.length && !chosen.length) return null
  return <section className="overall candidates" aria-label="整体候选">
    <h2>整体候选 · {task.owner}负责</h2>
    {missing.map(r => <small key={r.id}>尚未整合：子任务 #{r.childTaskId} 复核 #{r.id} · {r.paths.join('、')}</small>)}
    {included.some(id => !chosen.some(r => r.id === id)) && <strong>采用范围已变化，所选候选仍保留原内容。</strong>}
    {!!chosen.length && !task.acceptedAt && !task.canceledAt && <form onSubmit={e => {
      e.preventDefault(); void integrate(new FormData(e.currentTarget).get('command'))
    }}>
      <label>联调命令<textarea name="command" placeholder="可留空，仅合成；命令在一次性副本中执行" /></label>
      <button disabled={busy}>{busy ? '正在集成和联调…' : '集成已采用文件'}</button>
    </form>}
    {error && <div role="alert">{error}</div>}
    {current && <>
      <label>集成记录<select value={current.id} onChange={e => select(e.target.value)}>
        {versions.map((c, i) => <option key={c.id} value={c.id}>第 {versions.length - i} 次 · {time(c.createdAt)} · {c.tree?.slice(0, 12) ?? '未合成'}</option>)}
      </select></label>
      {current !== versions[0] && <small>有更新的集成记录，仍在查看所选版本。</small>}
      {current.problem && <strong>{current.problem}</strong>}
      {current.tree && <div>共同起点 {current.base}<p>候选 {current.tree}</p>实际差异：{current.files!.join('、') || '无'}
        <button onClick={() => void api(`${path}/${current.id}`).then(({ patch }) => setDiff({ id: current.id, patch }))
          .catch(e => fail(String(e)))}>查看实际差异</button>
        {diff?.id === current.id && <pre>{diff.patch}</pre>}
      </div>}
      {current.inputs.map(input => <div key={input.runId}>
        <a href={`#desk/${input.taskId}/${input.runId}`}>子任务 #{input.taskId} · 复核 #{input.reviewIds.join('、#')} · {input.tree}</a>
        <small>实际起点 {input.base}{input.predecessor && ` · 前置交付 ${input.predecessor}`}{input.startCandidateId && ` · 前置候选 ${input.startCandidateId}`}</small>
        {input.paths.join('、')}
      </div>)}
      {current.verification ? <div>
        <strong>{current.verification.code ? '联调失败 · 请安排修正、重新采用并复验' : '联调通过'}</strong>
        <pre>{current.verification.command}{'\n'}{current.verification.output}</pre>
      </div> : current.tree && <strong>尚未联调</strong>}
      {!sameRequirements(items, current.items) && <strong>要求已变化，请按现行要求重新核对。</strong>}
      {current.historical && <strong>原资源无法核实，仅可查看历史记录。</strong>}
      {current.tree && !current.historical && !task.acceptedAt && !task.canceledAt && <form onSubmit={e => {
        e.preventDefault(); void deliver(Number(new FormData(e.currentTarget).get('agent')))
      }}>
        <label>交付人<select name="agent" required defaultValue={task.ownerAgentId ?? ''}>
          <option value="">选择执行者</option>
          {desk.agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
        </select></label>
        <small>启动一次父任务执行，交回指定版本。联调未通过时只交阶段成果。</small>
        <button disabled={busy}>交回此候选</button>
      </form>}
    </>}
  </section>
}
