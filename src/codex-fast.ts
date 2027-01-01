import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { getAgentDir } from '@earendil-works/pi-coding-agent'

export const codexFastProviders = ['openai', 'openai-codex']
export const rootTask = 'SELECT coalesce(parentTaskId, id) FROM tasks WHERE id=?'

export function codexFastPath() {
  const path = join(getAgentDir(), 'npm', 'node_modules', '@calesennett', 'pi-codex-fast', 'extensions', 'codex-fast.ts')
  return existsSync(path) ? path : undefined
}
