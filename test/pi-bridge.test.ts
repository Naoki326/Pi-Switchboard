import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { test } from 'node:test'
import { resolve } from 'node:path'
import { piArgs } from '../src/pi-launch.ts'

// Exercise the extension contract and the inherited pipe, without launching an unsandboxed Pi.
test('固定试单桥只传原文，按宿主的流和用量交回回答', { timeout: 5000 }, async t => {
  const path = resolve('src/pi-bridge.mjs')
  const args = piArgs(path)
  assert.equal(args[args.indexOf('-e') + 1], path)
  for (const flag of ['--no-extensions', '--no-session', '--no-mcp', '--no-context-files', '--no-tools', '--offline'])
    assert.ok(args.includes(flag))
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import install from './src/pi-bridge.mjs'
    let literal, run, text
    install({
      registerCommand(name, cmd) { if (name === 'literal') literal = cmd },
      registerProvider(name, p) { run = p.streamSimple },
      sendUserMessage(value) { text = value }, getActiveTools() { return [] },
    })
    await literal.handler(JSON.stringify({ message: '/skill:test\\n正文' }))
    const stream = run({ id: 'trial', provider: 'switchboard', api: 'trial' }, {
      messages: [{role:'system', content:'Pi', toolsAdded:[]}, {role:'user', content:[{type:'text', text}]}],
    }, { apiKey: 'not-for-export' })
    for await (const event of stream) console.log(JSON.stringify(event))
  `], { env: {}, timeout: 4000, stdio: ['ignore', 'pipe', 'inherit', 'ignore', 'ignore', 'pipe'] })
  t.after(() => { child.kill() })
  const pipe = child.stdio.at(5)!
  const closed = once(child, 'close')
  let output = ''
  child.stdout!.on('data', chunk => { output += chunk })
  const [request] = await Promise.race([once(pipe, 'data'), closed.then(() => { throw Error('桥提前退出') })])
  assert.deepEqual(JSON.parse(request), { type: 'trial', question: '/skill:test\n正文' })
  const usage = { input: 9, output: 3, totalTokens: 12, cacheRead: 0, cacheWrite: 0,
    cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } }
  assert.ok('write' in pipe)
  pipe.write('{"type":"text_delta","delta":"甲\u2028乙"}\n')
  pipe.write(JSON.stringify({ type: 'done', usage }) + '\n')
  assert.deepEqual(await closed, [0, null])
  const events = output.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(events.map(e => e.type), ['start', 'text_start', 'text_delta', 'text_end', 'done'])
  assert.equal(events.at(-1).message.content[0].text, '甲\u2028乙')
  assert.deepEqual(events.at(-1).message.usage, usage)
})
