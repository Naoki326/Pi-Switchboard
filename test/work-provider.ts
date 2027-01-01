import type { TestContext } from 'node:test'
import { serve, temporaryRoot } from './fixture.ts'
import { simulator } from './provider.ts'

type ProviderOptions = { beforeReply?: () => Promise<void>; contextWindow?: number }

// Restart only the workbench. Changing the provider port also changes the session binding.
export async function sameProviderAt(t: TestContext, dir: string, options?: ProviderOptions) {
  const lab = await simulator(dir, false, options?.beforeReply, options?.contextWindow)
  t.after(lab.close)
  return async (preload?: URL) => {
    const app = await serve(dir, lab.agentDir, true, false, undefined, preload)
    return { ...app, project: lab.project, second: lab.second }
  }
}

export async function sameProvider(t: TestContext, options?: ProviderOptions) {
  const start = await sameProviderAt(t, temporaryRoot('switchboard-work-restart-'), options)
  return async () => {
    const app = await start()
    t.after(app.close)
    return app
  }
}
