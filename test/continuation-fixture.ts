import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { launch } from './fixture.ts'

export const baseline = 'ed96c1b6cf232917ddf0fb00f82de919fde3eace'

export async function oldHost(revision = baseline) {
  mkdirSync('.scratch', { recursive: true })
  const cwd = mkdtempSync('.scratch/continuation-old-')
  const cleanup = () => rmSync(cwd, { recursive: true, force: true })
  try {
    const input = execFileSync('git', ['archive', revision, 'package.json', 'src', 'test', 'web/*.ts'],
      { timeout: 10000, maxBuffer: 32 * 1024 * 1024 })
    execFileSync('tar', ['-xf', '-'], { cwd, input, timeout: 10000 })
    const old: typeof import('./fixture.ts') = await import(pathToFileURL(join(cwd, 'test/fixture.ts')).href)
    return { launch: old.launch, cleanup }
  } catch (error) {
    cleanup()
    throw error
  }
}

export async function round(app: Awaited<ReturnType<typeof launch>>, goal = '按完全离线标准调研协作框架') {
  const { id } = await app.request('/tasks', { goal })
  if (id === 1) {
    for (const name of ['负责人', '林深', '青禾']) await app.request('/agents', {
      name, role: '选型', provider: 'lab', model: name === '负责人' ? 'lead' : 'scout',
    })
  }
  const team = await app.request(`/tasks/${id}/team`, { revision: 0, ownerAgentId: 1, participantIds: [] })
  return (await app.request(`/tasks/${id}/runs`, { agentId: 1, consultantIds: [2, 3],
    transferId: team.teamChanges[0].id, collaborate: true, autonomous: true, requestId: 'go' })).id as string
}
