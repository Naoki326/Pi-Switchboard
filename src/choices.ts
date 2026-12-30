import type { PiSettings } from './capabilities.ts'
import type { Agent, Model } from './model.ts'

export type Options = Partial<Omit<PiSettings, 'defaultModel'>> & { flags?: Record<string, boolean> }
export type PresetInfo = { id: string; name: string; description: string; model?: Model }
export type Preset = PresetInfo & { options: Options }
export type MemberProfile = { model: Model; base: Options; presets: Preset[]; defaultPresetId: string | null; revision: string }
export type Choice = { id: string; name: string; options: Options }
export type Performer = Agent & { choice?: Choice }

export function overlay(base: Options, patch?: Options): Options {
  return { ...base, ...patch, flags: { ...base.flags, ...patch?.flags } }
}

// Omitted means the member's current default. Explicit base bypasses that default.
export function selected<T extends PresetInfo>(member: { presets?: T[]; defaultPresetId?: string | null }, id?: string | null) {
  const key = id ?? member.defaultPresetId
  return !key || key === 'base' ? undefined : member.presets?.find(p => p.id === key)
}
