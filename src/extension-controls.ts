import type { DatabaseSync } from 'node:sqlite'
import type { ExtensionShortcut, LoadExtensionsResult } from '@earendil-works/pi-coding-agent'

export type ExtensionFlags = Record<string, boolean>
export type FlagChange = { id: string; enabled: boolean }
type Control = { id: string; name: string; owner: string; description?: string }

export function extensionState(db: DatabaseSync, scope: string) {
  const row = db.prepare('SELECT status,flags FROM extension_state WHERE scope=?').get(scope)
  if (!row) return {}
  const status = Object.values<string>(JSON.parse(String(row.status)))
  return {
    extensionStatus: status.length ? status : undefined,
    extensionFlags: row.flags === '{}' ? undefined : JSON.parse(String(row.flags)) as ExtensionFlags,
  }
}

export function extensionControls(db: DatabaseSync, scope: () => string, loaded: LoadExtensionsResult, owners: Map<string, string>) {
  const switches: (Control & { enabled: boolean })[] = []
  const actions = new Map<string, { item: Control; handler: ExtensionShortcut['handler'] }>()
  for (const extension of loaded.extensions) {
    const owner = owners.get(extension.resolvedPath)
    if (!owner) continue
    for (const flag of extension.flags.values()) {
      if (flag.type !== 'boolean') continue
      const { name, description } = flag
      switches.push({ id: JSON.stringify([owner, name]), owner, name, description, enabled: flag.default === true })
    }
    for (const { shortcut: name, description, handler } of extension.shortcuts.values()) {
      const id = JSON.stringify([owner, name])
      actions.set(id, { item: { id, name, owner, description }, handler })
    }
  }
  const shortcuts = Array.from(actions.values(), action => action.item)
  const read = switches.length && db.prepare('SELECT flags FROM extension_state WHERE scope=?')
  function apply() {
    if (!read) return {}
    const flags: ExtensionFlags = JSON.parse(String(read.get(scope())?.flags ?? '{}'))
    for (const item of switches) {
      if (!Object.hasOwn(flags, item.id)) continue
      item.enabled = flags[item.id]
      loaded.runtime.flagValues.set(item.name, item.enabled)
    }
    return flags
  }
  function change({ id, enabled }: FlagChange) {
    if (!switches.some(s => s.id === id)) throw Error('找不到可用的插件开关')
    db.prepare(`INSERT INTO extension_state(scope,flags) VALUES (?,?)
      ON CONFLICT(scope) DO UPDATE SET flags=json_patch(flags,excluded.flags)`).run(scope(), JSON.stringify({ [id]: enabled }))
  }
  function shortcut(id: string) {
    const action = actions.get(id)
    if (!action) throw Error('找不到该插件快捷操作，请刷新后重试')
    return action.handler
  }
  return { apply, change, shortcut, switches, shortcuts }
}
