import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { getAgentDir, type AgentSession, type LoadExtensionsResult, type ResolvedCommand } from '@earendil-works/pi-coding-agent'

export const codexFastProviders = ['openai', 'openai-codex']
export const rootTask = 'SELECT coalesce(parentTaskId, id) FROM tasks WHERE id=?'

export function codexFastPath() {
  const path = join(getAgentDir(), 'npm', 'node_modules', '@calesennett', 'pi-codex-fast', 'extensions', 'codex-fast.ts')
  return existsSync(path) ? path : undefined
}

export function fastSwitch(path: string, read: () => boolean) {
  let enabled = read()
  let session: AgentSession
  let command: ResolvedCommand
  async function sync() {
    if (enabled !== read()) await toggle(true)
  }
  function configure({ extensions, runtime, errors }: LoadExtensionsResult) {
    const index = extensions.findIndex(e => e.resolvedPath === path)
    const plugin = index < 0 ? undefined : extensions.splice(index, 1)[0]
    if (errors.some(e => e.path === path) || !plugin?.commands.has('codex-fast') || !plugin.handlers.has('before_provider_request')) {
      return 'Codex Fast 加载失败，请检查插件版本和依赖'
    }
    if (extensions.some(e => e.commands.has('codex-fast'))) return 'Codex Fast 命令重名，请检查已启用的扩展'
    extensions.push(plugin)
    runtime.flagValues.set('fast', enabled)
    runtime.flagValues.set('no-fast', !enabled)
  }
  function bind(value: AgentSession) {
    session = value
    command = session.extensionRunner.getCommand('codex-fast')!
  }
  async function toggle(silent = false) {
    const ctx = session.extensionRunner.createCommandContext()
    if (silent) Object.defineProperty(ctx, 'ui', { value: { ...ctx.ui, notify() {} } })
    await command.handler('', ctx)
    enabled = !enabled
    return enabled
  }
  return { sync, configure, bind, toggle }
}
