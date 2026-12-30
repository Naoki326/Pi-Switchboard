// Test-only boundary probe. Record the actual snapshot passed by the server, then stop
// before any workspace or model operations. Never report a simulated project build.
import { registerHooks } from 'node:module'

const development = new URL('../src/development.ts', import.meta.url).href
registerHooks({
  load(url, context, next) {
    if (url !== development) return next(url, context)
    return { shortCircuit: true, format: 'module', source: `
      import { appendFileSync } from 'node:fs'
      import { join } from 'node:path'
      export async function openWorkspace(dir, id, cwd, prior) {
        appendFileSync(join(dir, 'observed.jsonl'), JSON.stringify({ id, cwd, prior }) + '\\n')
        throw Error('仅观测工作区入参，未运行项目')
      }` }
  },
})
