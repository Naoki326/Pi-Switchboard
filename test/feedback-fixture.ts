import type { TestContext } from 'node:test'
import type { Task } from '../src/model.ts'
import { launch, waitRun } from './fixture.ts'

export async function feedbackFixture(t: TestContext, project: boolean, goal: string, role: string) {
  const app = await launch()
  t.after(app.close)
  const { request } = app
  const agent = (name: string) => request('/agents', { name, role, provider: 'lab', model: 'scout' })
  const lead = await agent('林深')
  const projectId = project ? (await request('/projects', { path: app.project })).id : null
  const { id } = await request('/tasks', { goal, projectId })
  const root = `/tasks/${id}`
  const task = async (): Promise<Task> => (await request('/desk')).tasks[0]
  const team = await request(root + '/team', { revision: 0, ownerAgentId: lead.id, participantIds: [] })
  const run = async (requestId: string, input = {}) => {
    const { id } = await request(root + '/runs', { requestId, agentId: lead.id, ...input })
    return waitRun(app, id, r => r.status === 'succeeded')
  }
  const original = await run('source')
  const review = { ownerChangeId: team.teamChanges[0].id, projectId, revision: original.revision }
  return { app, root, task, run, agent, lead, original, review }
}
