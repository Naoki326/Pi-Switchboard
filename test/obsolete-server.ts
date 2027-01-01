import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

export function assertRejectsResourceSchema(cwd: string, copy: string) {
  const rejected = spawnSync(process.execPath, ['src/server.ts'], { cwd, timeout: 10000, encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: copy, PI_CODING_AGENT_DIR: join(copy, 'pi-config'),
      SWITCHBOARD_DIR: copy, SWITCHBOARD_LAB: '1', PORT: '0' } })
  assert.equal(rejected.status, 1, rejected.stderr)
  assert.match(rejected.stderr, /no such column: project\.path/)
  assert.doesNotMatch(rejected.stdout, /http:\/\//)
}
