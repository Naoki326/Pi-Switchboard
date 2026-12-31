import { useState } from 'react'
import { Pencil, Plus } from 'lucide-react'
import type { Crew } from '../src/model.ts'
import { api, Modal } from './forms.tsx'
import type { GuildMember } from './guild.ts'
import './crews.css'

type Props = {
  crews: Crew[]
  crew?: Crew
  people: GuildMember[]
  editable: boolean
  choose: (id?: number) => void
  refresh: () => Promise<void>
}

export function CrewBar({ crews, crew, people, editable, choose, refresh }: Props) {
  const [editing, edit] = useState<Crew | 'new'>()
  const names = new Map(people.map(({ agent, name }) => [agent.id, name]))
  const missing = crew?.members.filter(m => !names.has(m.agentId)) ?? []
  if (!editable && !crews.length) return null
  return <section className="crew-bar" aria-label="团队选择">
    <div className="crew-switch">
      <div className="roster-filters" role="group" aria-label="按团队筛选">
        <button aria-pressed={!crew} data-focus="everyone" onClick={() => choose()}>全部成员</button>
        {crews.map(c => <button key={c.id} aria-pressed={crew?.id === c.id} data-focus={'crew-' + c.id}
          onClick={() => choose(c.id)}>{c.name}</button>)}
      </div>
      {editable && <button onClick={() => edit('new')} aria-haspopup="dialog"><Plus/>新建团队</button>}
    </div>
    {crew && <div className="crew-summary">
      <div className="line">
        <h2>{crew.name}</h2>
        <span>负责人：{names.get(crew.leadId) ?? `已失效 #${crew.leadId}`}</span>
        {editable && <button className="end" onClick={() => edit(crew)} aria-haspopup="dialog"><Pencil/>编辑团队</button>}
      </div>
      {!!missing.length && <p role="status" className="danger">{missing.length} 位成员已失效，请编辑团队更新名单。</p>}
      {crew.habit && <p className="crew-habit"><b>协作习惯</b> {crew.habit}</p>}
    </div>}
    {editing && editable && <CrewEditor crew={editing === 'new' ? undefined : editing} people={people} names={names}
      close={() => edit(undefined)} saved={async id => {
        await refresh()
        edit(undefined)
        choose(id)
      }}/>}
  </section>
}

function CrewEditor({ crew, people, names, close, saved }: {
  crew?: Crew
  people: GuildMember[]
  names: Map<number, string>
  close: () => void
  saved: (id: number) => Promise<void>
}) {
  const [name, setName] = useState(crew?.name ?? '')
  const [leadId, setLead] = useState(crew?.leadId)
  const [members, setMembers] = useState(crew?.members ?? [])
  const [habit, setHabit] = useState(crew?.habit ?? '')
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  const duties = new Map(members.map(m => [m.agentId, m.duty]))
  const missing = members.filter(m => !names.has(m.agentId))
  const validLead = leadId !== undefined && names.has(leadId) && duties.has(leadId)
  const canSave = !busy && !!name.trim() && validLead && !missing.length

  function include(agentId: number) {
    if (!duties.has(agentId)) setMembers([...members, { agentId, duty: '' }])
  }
  function remove(agentId: number) {
    setMembers(members.filter(m => m.agentId !== agentId))
  }
  async function save() {
    if (!canSave) return
    setBusy(true)
    fail('')
    try {
      const body = { name: name.trim(), leadId, members, habit }
      const result: Crew = crew ? await api('/crews/' + crew.id, { revision: crew.revision, ...body }) : await api('/crews', body)
      await saved(result.id)
    } catch (e) {
      fail(String(e))
      setBusy(false)
    }
  }

  return <Modal title={crew ? '编辑团队' : '新建团队'} close={busy ? () => {} : close}>
    <form className="sb-editor crew-editor" aria-busy={busy} onSubmit={e => { e.preventDefault(); void save() }}>
      <fieldset disabled={busy}>
        <label>团队名称<input data-initial-focus required maxLength={60} value={name} onChange={e => setName(e.target.value)}/></label>
        <label>团队负责人<select required value={validLead ? leadId : ''} onChange={e => {
          const id = Number(e.target.value)
          setLead(id)
          include(id)
        }}>
          <option value="" disabled>{leadId === undefined ? '选择负责人' : '原负责人已失效，请重新选择'}</option>
          {people.map(({ agent, name }) => <option key={agent.id} value={agent.id}>{name}</option>)}
        </select></label>
        <div role="group" aria-label="团队成员">
          <b>成员与分工</b>
          <small>{people.length ? '负责人自动加入。组内职责只用于这个团队。' : '请先在团队大厅添加成员。'}</small>
          {missing.map(({ agentId, duty }) => <div key={agentId} className="crew-member">
            <span className="danger">{agentId === leadId ? '负责人' : '成员'} #{agentId} 已失效{duty && ` · ${duty}`}</span>
            <button type="button" className="end" aria-label={`移除失效成员 #${agentId}`} onClick={() => remove(agentId)}>移除</button>
          </div>)}
          {people.map(({ agent: { id, role }, name }) => <div key={id} className="crew-member">
            <label><input type="checkbox" aria-label={name} checked={duties.has(id)} disabled={leadId === id}
              onChange={e => e.target.checked ? include(id) : remove(id)}/>
              <span>{name}{leadId === id && <span className="team-pill">负责人</span>}<small>{role}</small></span>
            </label>
            {duties.has(id) && <input aria-label={`${name} 的组内职责`} placeholder="组内职责（选填）" maxLength={200}
              value={duties.get(id)} onChange={e => setMembers(members.map(m => m.agentId === id ? { ...m, duty: e.target.value } : m))}/>}
          </div>)}
        </div>
        <label>协作习惯<textarea rows={3} maxLength={2000} placeholder="例如，先对齐需求，再并行开发和准备验收用例。" value={habit}
          onChange={e => setHabit(e.target.value)}/></label>
      </fieldset>
      <footer className="sb-actions">
        {error && <div role="alert">{error}</div>}
        <button type="button" disabled={busy} onClick={close}>取消</button>
        <button className="primary" disabled={!canSave}>保存团队</button>
      </footer>
    </form>
  </Modal>
}
