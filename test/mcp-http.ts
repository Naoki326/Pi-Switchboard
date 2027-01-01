import { fork } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { temporaryRoot } from './fixture.ts'

type ToolCall = { name: string; arguments: Record<string, unknown> }
type Options = { mode?: string; flag?: string; state?: string }

// The test owns the service, not the workbench that may restart mid-call.
export async function mcpHttp(t: TestContext, dir: string, { mode = 'recovery', flag = '', state }: Options = {}) {
  const root = temporaryRoot('mcp-service-')
  const setState = (value: string) => writeFileSync(join(root, 'status'), value)
  if (state) setState(state)
  const child = fork(new URL('./mcp-fixture.mjs', import.meta.url), [mode, flag, '--http'], {
    cwd: root, env: { HOME: root }, execArgv: [],
  })
  const exit = once(child, 'exit')
  t.after(async () => {
    if (child.connected) child.disconnect()
    const [code, signal] = await exit
    if (code !== 0) throw Error('MCP 服务异常退出 ' + (signal ?? code))
  })
  const [url] = await Promise.race([
    once(child, 'message'),
    exit.then(() => { throw Error('MCP 服务启动失败') }),
  ])
  const fixture = { url, readOnly: mode === 'recovery' ? ['operation_status'] : ['lookup'] }
  writeFileSync(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { fixture } }))
  const ledger = join(root, 'calls.jsonl')
  return { root, setState, releaseStatus: () => child.send('release'), calls(): ToolCall[] {
    if (!existsSync(ledger)) return []
    return readFileSync(ledger, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  } }
}
