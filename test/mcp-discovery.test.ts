import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { calls, launch } from './fixture.ts'

test('按需发现拒绝未隔离的 MCP stdio，不能尝试启动服务', { timeout: 15000 }, async t => {
  // Trap the attempt before the OS can start anything, even on the broken path.
  const probe = `
    import { ChildProcess } from 'node:child_process'
    import { writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    const spawn = ChildProcess.prototype.spawn
    ChildProcess.prototype.spawn = function (options) {
      if (options.file !== 'unavailable-mcp-probe') return spawn.call(this, options)
      writeFileSync(join(process.env.SWITCHBOARD_DIR, 'attempted'), '')
      throw Error('unexpected stdio launch')
    }`
  const app = await launch(undefined, { preload: new URL('data:text/javascript,' + encodeURIComponent(probe)) })
  t.after(app.close)
  writeFileSync(join(app.dir, 'mcp.json'), JSON.stringify({ mcpServers: { bare: { command: 'unavailable-mcp-probe' } } }))
  const { revision } = await app.request('/capabilities')
  const discover = (name: string) => app.request('/capabilities/discover', { section: 'mcp', revision, name })
  await assert.rejects(discover('bare'), /无法发现 MCP/)
  assert.equal(existsSync(join(app.dir, 'attempted')), false)
  const builtin = await discover('pi-switchboard')
  assert.ok(builtin.tools.some((tool: { name: string }) => tool.name === 'task_search'))
  assert.deepEqual(calls(app.dir), [])
})
