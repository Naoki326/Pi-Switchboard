import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import type { Mail } from '../src/mail.ts'
import { simulator } from './provider.ts'
import { serve } from './fixture.ts'

export const goal = '推进工作台验收流程改进：验收只锁定当次交付版本，已验收工作可补充意见、重新打开或继续推进。'
export const discussion = '为什么验收的工作不能再改状态去继续提出意见或者继续推进？'
export async function instance(dir = mkdtempSync(join(tmpdir(), 'workbench-'))) {
  const lab = await simulator(dir)
  const marker = 'isolated-source-' + crypto.randomUUID()
  writeFileSync(join(lab.project, 'marker.txt'), marker)
  writeFileSync(join(lab.second, 'marker.txt'), 'unrelated')
  const app = await serve(dir, lab.agentDir, true, false, undefined, undefined, lab.project)
  if (!(await app.request('/desk')).agents.length) {
    await app.request('/projects', { path: lab.second })
    for (const name of ['青禾', '经理']) await app.request('/agents', { name, role: name, provider: 'lab', model: 'scout' })
  }
  const register = () => app.request('/projects', { path: lab.project })
  async function send(question: string, replyTo?: number, confirmTools = false, agentId = 1) {
    const { id } = await app.request('/mail', { agentId, requestId: crypto.randomUUID(), question, replyTo, confirmTools })
    await app.request(`/mail/${id}/wake`, {})
    return async () => poll(async () => (await app.request('/mail') as Mail[]).find(m => m.id === id && m.status !== 'running'))
  }
  return { ...app, project: lab.project, second: lab.second, marker, register, send, async close() { await app.close(); await lab.close() } }
}
export async function poll<T>(read: () => Promise<T | undefined>) {
  const limit = Date.now() + 20000
  while (Date.now() < limit) {
    const value = await read()
    if (value) return value
    await delay(50)
  }
  throw Error('等待模拟结果超时')
}
