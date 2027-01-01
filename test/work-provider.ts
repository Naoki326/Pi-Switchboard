import type { TestContext } from 'node:test'
import { serve, temporaryRoot } from './fixture.ts'
import { simulator } from './provider.ts'

// Restart only the workbench. Changing the provider port also changes the session binding.
export async function sameProvider(t: TestContext, options?: { beforeReply?: () => Promise<void>; contextWindow?: number }) {
  const dir = temporaryRoot('switchboard-work-restart-')
  const lab = await simulator(dir, false, options?.beforeReply, options?.contextWindow)
  t.after(lab.close)
  return async () => {
    const app = await serve(dir, lab.agentDir, true)
    t.after(app.close)
    return { ...app, project: lab.project, second: lab.second }
  }
}
