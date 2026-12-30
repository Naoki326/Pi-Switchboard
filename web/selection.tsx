import type { Agent } from '../src/model.ts'
import { selected } from '../src/choices.ts'

export function PresetPicker({ agent, value, change, disabled }: {
  agent?: Agent; value?: string | null; change: (id?: string) => void; disabled?: boolean
}) {
  if (!agent) return null
  const preset = selected(agent, value)
  const missing = value && value !== 'base' && !preset
  if (!agent.presets?.length && !missing) return null
  const model = preset?.model ?? agent
  return <label className="preset-picker">使用预设
    <select aria-label="使用预设" disabled={disabled} value={value ?? ''} onChange={e => change(e.target.value || undefined)}>
      <option value="">跟随默认 · {selected(agent)?.name ?? '成员基础'}</option>
      <option value="base">成员基础</option>
      {agent.presets?.map(p => <option value={p.id} key={p.id}>{p.name}</option>)}
      {missing && <option value={value} disabled>预设已删除，请重新选择</option>}
    </select>
    {missing ? <small className="danger">请重新选择预设</small> : <small>{model.provider} / {model.model}{preset?.description && ' · ' + preset.description}</small>}
  </label>
}
