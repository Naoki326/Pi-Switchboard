import type { Desk, RunSummary, Task } from '../src/model.ts'

export const agents = ['星河', '晨雾', '白榆', '霜月'].map((name, index) => ({
  id: index + 1, name, role: ['协调', '设计', '全栈工程师', '独立测试'][index], provider: 'sample', model: 'sample',
}))
const createdAt = '2026-01-01T00:00:00.000Z'

export function snapshot(stage: number): Desk {
  const run = (id: number): RunSummary => ({
    cycle: 0, id: `example-${id}`, agentId: id, executor: agents[id - 1].name, taskId: 7, consultants: [],
    role: agents[id - 1].role,
    access: id === 3 ? 'develop' : 'inspect', parentRunId: id === 1 ? null : 'example-1',
    autonomous: id === 1, collaborate: true, nextStep: id === 1 ? '整理同伴回报' : null,
    assignment: [null, '绘制灯塔图纸', '制作灯塔模型', '核对尺寸与光路'][id - 1],
    status: id === 1 || stage >= 3 || (stage === 2 && id === 2) ? 'succeeded' : 'running',
    revision: null, rejectedAt: null, resumedFrom: null, transferId: null, replyTo: null,
    provider: null, model: null, cwd: null, lastActivity: null, question: null, sourceRunId: null,
    startedAt: createdAt, endedAt: null, output: '', error: null, sessionId: null,
  })
  const question = '塔顶的灯罩要用琥珀色还是海蓝色？'
  const parent = run(1)
  const task: Task = {
    cycle: 0, acceptances: [], id: 7, goal: '为港口制作一座灯塔模型', projectId: 1, participantIds: [2, 3, 4], ownerAgentId: 1,
    agentId: null, teamChanges: [], consultations: [], priority: '普通', owner: '星河', creator: '样例',
    context: '', criteria: '', createdAt, acceptedAt: null, acceptedRunId: null, canceledAt: null, archivedAt: null,
    board: stage < 3 ? [] : [{ id: 71, taskId: 7, agentId: 1, author: '星河', kind: 'question',
      text: question, runId: 'example-5', createdAt, answer: stage === 4 ? '琥珀色' : null,
      answeredAt: stage === 4 ? createdAt : null, continuationId: null }],
    runs: !stage ? [] : stage < 3 ? [parent] : [
      { ...parent, id: 'example-5', resumedFrom: parent.id, nextStep: null, question }, parent,
    ],
    reviews: stage ? [run(2), run(3), run(4)] : [],
  }
  return { agents, tasks: [task], lab: true, projects: [] }
}
