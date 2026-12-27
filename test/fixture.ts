import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export async function launch(dir = mkdtempSync(join(tmpdir(), 'switchboard-test-'))) {
  const proc = fork(new URL('../src/server.ts', import.meta.url), {
    env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: dir, TMP: dir,
      HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, PORT: '0', SWITCHBOARD_DIR: dir }, execArgv: [],
  })
  const exit = once(proc, 'exit')
  const url = await Promise.race([
    once(proc, 'message').then(([url]) => String(url)),
    exit.then(([code]) => { throw Error('服务启动失败 ' + code) }),
  ])
  async function request(path: string, body?: object) {
    const response = await fetch(url + '/api' + path, body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    if (!response.ok) throw Error(await response.text())
    return response.json()
  }
  return { dir, url, request, async close() {
    if (proc.connected) proc.disconnect()
    await exit
  }}
}
