import { fork } from 'node:child_process'
import { simulator } from './provider.ts'
import { once } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { setTimeout } from 'node:timers/promises'
import type { Run } from '../src/model.ts'

export function calls(dir: string) {
  return readFileSync(join(dir, 'requests.jsonl'), 'utf8').split('\n').filter(Boolean)
    .map(line => JSON.parse(line)).filter(request => request.messages.at(-1).role === 'user')
    .map(({ messages, model }) => {
      const { content } = messages.at(-1)
      const input = typeof content === 'string' ? content : content.map((part: { text: string }) => part.text).join('')
      return { input, model, messages }
    })
}

export async function prepare(app: Awaited<ReturnType<typeof launch>>, path = app.project, model = 'scout') {
  const project = await app.request('/projects', { path })
  const agent = await app.request('/agents', { name: '北辰', role: '分析冷启动链路', provider: 'lab', model })
  return { projectId: project.id, agentId: agent.id }
}

export function sessionFile(dir: string, sessionId: string) {
  const folder = join(dir, 'sessions')
  const file = readdirSync(folder).find(f => f.endsWith(sessionId + '.jsonl'))
  if (!file) throw Error('未找到会话 ' + sessionId)
  return join(folder, file)
}

export function messages(dir: string, sessionId: string) {
  return readFileSync(sessionFile(dir, sessionId), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line).message).filter(Boolean)
}

export async function waitRun(app: Awaited<ReturnType<typeof serve>>, id: string, match: (run: Run) => boolean, timeout = 20000) {
  const deadline = Date.now() + timeout
  while (true) {
    const tasks: { runs: Run[] }[] = await app.request('/tasks')
    const run = tasks.flatMap(t => t.runs).find(r => r.id === id)
    if (run && match(run)) return run
    if (!run || run.status === 'failed' || Date.now() > deadline) throw Error(JSON.stringify(run))
    await setTimeout(60)
  }
}
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function temporaryRoot(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  return process.platform === 'darwin' ? realpathSync(dir) : dir
}

export async function launch(dir = temporaryRoot('switchboard-test-'), options?: { unknownTool?: boolean; preload?: URL; beforeReply?: () => Promise<void>; contextWindow?: number; rehearsal?: () => object | undefined }) {
  const lab = await simulator(dir, options?.unknownTool, options?.beforeReply, options?.contextWindow, options?.rehearsal)
  const app = await serve(dir, lab.agentDir, true, false, undefined, options?.preload).catch(async error => {
    await lab.close()
    throw error
  })
  return { ...app, project: lab.project, second: lab.second, async close() {
    try { await app.close() } finally { await lab.close() }
  }}
}

export async function serve(dir: string, agentDir: string, lab = false, practice = false, proxy?: string, preload?: URL, cwd?: string) {
  const proc = fork(new URL('../src/server.ts', import.meta.url), {
    cwd,
    env: { SWITCHBOARD_MAC_BROWSERS: process.env.SWITCHBOARD_MAC_BROWSERS, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, SWITCHBOARD_PRACTICE: practice ? '1' : '', SWITCHBOARD_LAB: lab ? '1' : '', PI_CODING_AGENT_DIR: agentDir, SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: dir, TMP: dir,
      HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, PORT: '0', SWITCHBOARD_DIR: dir }, execArgv: preload ? ['--import', preload.href] : [],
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
    const [code, signal] = await exit
    if (code !== 0) throw Error('服务异常退出 ' + (signal ?? code))
  }}
}
