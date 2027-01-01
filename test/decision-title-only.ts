import { registerHooks } from 'node:module'
import { runContext as compose } from '../src/run-context.ts'
export * from '../src/run-context.ts'

// Drop the decision before Pi receives the prompt. Keep the real composer, native
// input, provider and receipt writers; the dispatched requirements are unchanged.
export function runContext(...[manager, work, request]: Parameters<typeof compose>) {
  const title = work.brief.split('\n', 1)[0].slice('工作目标：'.length)
  return compose(manager, { ...work, brief: title, team: '', board: () => [] }, request)
}

const investigation = new URL('../src/pi.ts', import.meta.url).href
if (process.env.SWITCHBOARD_LAB !== '1') throw Error('仅用于隔离回环')
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === investigation && specifier === './run-context.ts')
      return { shortCircuit: true, url: import.meta.url }
    return next(specifier, context)
  },
})
