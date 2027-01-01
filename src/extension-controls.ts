import type { DatabaseSync } from 'node:sqlite'
import type { openExtensions } from './extensions.ts'

export type ExtensionFlags = Record<string, boolean>
export type FlagChange = { id: string; enabled: boolean }

export function extensionState(db: DatabaseSync, scope: string) {
  const row = db.prepare('SELECT status,flags FROM extension_state WHERE scope=?').get(scope)
  if (!row) return {}
  const status = Object.values<string>(JSON.parse(String(row.status)))
  return {
    extensionStatus: status.length ? status : undefined,
    extensionFlags: row.flags === '{}' ? undefined : JSON.parse(String(row.flags)) as ExtensionFlags,
  }
}

export function extensionControls(db: DatabaseSync, scope: string, entries: Awaited<ReturnType<typeof openExtensions>>['entries']) {
  const id = (owner: string, name: string) => JSON.stringify([owner, name])
  const switches = entries.flatMap(({ owner, flags }) => flags.flatMap(({ name, description, enabled }) =>
    enabled === undefined ? [] : [{ id: id(owner, name), owner, name, description, enabled }]))
  const shortcuts = entries.flatMap(({ owner, shortcuts }) => shortcuts.map(({ name, description }) =>
    ({ id: id(owner, name), owner, name, description })))
  function apply() {
    const flags = extensionState(db, scope).extensionFlags ?? {}
    for (const item of switches) if (Object.hasOwn(flags, item.id)) item.enabled = flags[item.id]
    return { flags, values: Object.fromEntries(switches.map(item => [item.name, item.enabled])) }
  }
  function change({ id, enabled }: FlagChange) {
    if (!switches.some(s => s.id === id)) throw Error('找不到可用的插件开关')
    db.prepare(`INSERT INTO extension_state(scope,flags) VALUES (?,?)
      ON CONFLICT(scope) DO UPDATE SET flags=json_patch(flags,excluded.flags)`).run(scope, JSON.stringify({ [id]: enabled }))
  }
  function shortcut(key: string) {
    const action = shortcuts.find(s => s.id === key)
    if (!action) throw Error('找不到该插件快捷操作，请刷新后重试')
    const entry = entries.find(e => e.owner === action.owner && e.shortcuts.some(s => s.name === action.name))!
    return { index: entry.index, name: action.name }
  }
  return { apply, change, shortcut, switches, shortcuts }
}
