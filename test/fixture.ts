import { fork } from 'node:child_process'
import { simulator } from './provider.ts'
import { once } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { setTimeout } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import type { Run, Task } from '../src/model.ts'

export function calls(dir: string) {
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true })
  try {
    return db.prepare('SELECT * FROM calls ORDER BY rowid').all() as { input: string; runId: string }[]
  } finally { db.close() }
}

export function messages(dir: string, sessionId: string) {
  const folder = join(dir, 'sessions')
  const file = readdirSync(folder).find(f => f.endsWith(sessionId + '.jsonl'))
  if (!file) throw Error('未找到会话 ' + sessionId)
  return readFileSync(join(folder, file), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line).message).filter(Boolean)
}

export async function waitRun(app: Awaited<ReturnType<typeof launch>>, id: string, match: (run: Run) => boolean) {
  const deadline = Date.now() + 20000
  while (true) {
    const tasks: Task[] = await app.request('/tasks')
    const run = tasks.flatMap(t => t.runs).find(r => r.id === id)
    if (!run || run.status === 'failed' || Date.now() > deadline) throw Error(JSON.stringify(run))
    if (match(run)) return run
    await setTimeout(60)
  }
}
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export async function launch(dir = mkdtempSync(join(tmpdir(), 'switchboard-test-'))) {
  const lab = await simulator(dir)
  const proc = fork(new URL('../src/server.ts', import.meta.url), {
    env: { PI_CODING_AGENT_DIR: lab.agentDir, SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: dir, TMP: dir,
      HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, PORT: '0', SWITCHBOARD_DIR: dir }, execArgv: [],
  })
  const exit = once(proc, 'exit').finally(lab.close)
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
  return { dir, url, request, project: lab.project, second: lab.second, async close() {
    if (proc.connected) proc.disconnect()
    await exit
  }}
}
