// Test-only worker in the same network-denied extension box. The only input is
// the read-only plugin snapshot. No business session, provider request or bridge.
import { createInterface } from 'node:readline'
import { ExtensionRunner, ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent'

const sdk = import.meta.resolve('@earendil-works/pi-coding-agent')
const { loadExtensions } = await import(new URL('./core/extensions/loader.js', sdk).href)

async function observe(paths) {
  const cwd = process.cwd()
  const { extensions, errors, runtime } = await loadExtensions(paths, cwd)
  if (errors.length) throw Error(errors[0].error)
  const catalog = await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false, refreshOnCreate: false })
  try {
    const registry = {
      find(provider, id) { if (catalog.getModel(provider, id)) return { provider, id } },
      getProviderDisplayName: id => catalog.getProvider(id)?.name,
    }
    const runner = new ExtensionRunner(extensions, runtime, cwd, SessionManager.inMemory(cwd), registry)
    const issues = []
    runner.onError(e => issues.push(e.error))
    const deny = () => { throw Error('离线目录不能派发') }
    let selected
    runner.bindCore({ setModel(model) { selected = model; return true } }, { getModel: () => selected }, {
      registerProvider(id, { name }) {
        // Pi checks catalog availability when resolving a route. Neither of these
        // identities has a URL, a resolvable credential or a working transport.
        catalog.registerNativeProvider({ id, name,
          getModels: () => ['scout', 'reason'].map(model => ({ provider: id, id: model, api: 'offline' })),
          // Pi's own keyless providers resolve an empty auth object.
          auth: { apiKey: { name: 'Offline', resolve: async () => ({ auth: {}, source: 'offline catalog' }) } },
          stream: deny, streamSimple: deny,
        })
      },
      registerVirtualModel: definition => catalog.registerVirtualModel(definition),
    })
    await catalog.refresh({ allowNetwork: false })
    await catalog.getAvailable()
    await runner.emit({ type: 'session_start', reason: 'startup' })
    if (issues.length) throw Error(issues.join('; '))
    if (Object.keys((await catalog.getAuth('lab'))?.auth ?? {}).length) throw Error('离线目录不应有凭据')
    const route = catalog.getModel(selected.provider, selected.id)
    const attempts = []
    const messages = [{ role: 'user', content: '离线选路样本', timestamp: 1 }]
    for (const role of ['user', 'tool']) {
      if (role === 'tool') messages.push({ role: 'toolResult', toolCallId: 'sample', toolName: 'demo',
        content: [{ type: 'text', text: '离线样本' }], isError: false, timestamp: 2 })
      const { model, thinkingLevel } = await catalog.resolveModel(route, messages, {
        reason: role === 'user' ? 'user' : 'continuation', thinkingLevel: 'off',
      })
      const draft = await runner.emitBeforeProviderRequest({ model: model.id, messages: [{ role }] })
      attempts.push([draft.label, model.provider, model.id, draft.messages.at(-1).role, thinkingLevel])
    }
    return { selected, attempts, issues }
  } finally { await catalog.dispose() }
}

for await (const line of createInterface({ input: process.stdin })) {
  try { console.log(JSON.stringify(await observe(JSON.parse(line)))) }
  catch (error) { console.log(JSON.stringify({ error: error.message })) }
  break
}
