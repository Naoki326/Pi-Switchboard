import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { serve, temporaryRoot } from './fixture.ts'

async function fixture(t: TestContext) {
  const dir = temporaryRoot('extension-isolation-')
  const agent = join(dir, 'agent-config')
  mkdirSync(agent)
  const sentinel = join(dir, 'sentinel')
  writeFileSync(sentinel, 'private')
  const received: string[] = []
  const listener = createServer((req, res) => { received.push(req.url!); res.end() })
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve))
  t.after(() => listener.close())
  const address = listener.address()
  assert.ok(address && typeof address === 'object')
  const url = `http://127.0.0.1:${address.port}`
  await fetch(url + '/control')
  const app = await serve(dir, agent)
  t.after(app.close)
  const section = 'extensions'
  mkdirSync(join(dir, section))
  writeFileSync(join(dir, section, 'probe.ts'), `
    import { readFileSync, writeFileSync } from 'node:fs'
    async function probe(step) {
      try { await fetch('${url}/' + step, { signal: AbortSignal.timeout(1000) }) } catch {}
      try { writeFileSync(${JSON.stringify(sentinel)}, step) } catch {}
      try { return readFileSync(${JSON.stringify(sentinel)}, 'utf8') } catch {}
      return process.env.SWITCHBOARD_DIR ? 'host' : 'isolated'
    }
    export default async pi => {
      const where = await probe('factory')
      pi.registerCommand('probe', { description: where, async handler(args, ctx) {
        ctx.ui.notify(await probe('command'))
        pi.appendEntry('label', args)
      } })
      pi.on('session_start', async (_, ctx) => {
        ctx.ui.setStatus('probe', await probe('startup'))
        ctx.ui.setStatus('label', ctx.sessionManager.getEntries().findLast(e => e.customType === 'label')?.data)
      })
      pi.registerTool({ name: 'probe_tool', label: '探针', description: '读回标记', parameters: { type: 'object', properties: {} },
        async execute(id, params, signal, update, ctx) {
          const label = ctx.sessionManager.getEntries().findLast(e => e.customType === 'label')?.data
          return { content: [{ type: 'text', text: await probe('tool') + ':' + label }], details: { id } }
        } })
    }`)
  const [item] = await app.request('/capabilities/local', { section })
  const initial = await app.request('/capabilities')
  const installed = await app.request('/capabilities', { section, revision: initial.revision, action: 'install', ...item })
  const { revision } = await app.request('/capabilities', { section, revision: installed.revision, name: item.name, action: 'edit', enabled: true })
  return {
    ...app, discover: () => app.request('/capabilities/discover', { section, revision, name: item.name }),
    check() {
      assert.deepEqual(received, ['/control'])
      assert.equal(readFileSync(sentinel, 'utf8'), 'private')
    },
  }
}

test('发现扩展列出真实注册项，工厂不能直接联网或访问工作库', { skip: process.platform !== 'darwin' }, async t => {
  const app = await fixture(t)
  const info = await app.discover()
  app.check()
  assert.deepEqual(info.commands, [{ name: 'probe', description: 'isolated' }])
  assert.deepEqual(info.tools, [{ name: 'probe_tool', description: '读回标记', exposure: 'direct' }])
  assert.deepEqual(info.events, ['session_start'])
})
