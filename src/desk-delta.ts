import type { Agent, Crew, Desk, Project, Task } from './model.ts'

export const deskDeltaEncoding = 'switchboard-desk'

export type DeskMetadata = Omit<Desk, 'tasks' | 'agents' | 'projects' | 'crews'>
export function deskMetadata({ tasks, agents, projects, crews, ...metadata }: Desk): DeskMetadata {
  return metadata
}

type ListDiff<T> = { order: number[]; upsert: T[] }
export type DeskDelta = {
  metadata?: DeskMetadata
  tasks?: ListDiff<Task>
  agents?: ListDiff<Agent>
  projects?: ListDiff<Project>
  crews?: ListDiff<Crew>
}

function mergeList<T extends { id: number }>(base: T[], change?: ListDiff<T>) {
  if (!change) return base
  const records = new Map([...base, ...change.upsert].map(row => [row.id, row]))
  const reordered: T[] = []
  for (const id of change.order) {
    const found = records.get(id)
    if (!found) return
    reordered.push(found)
  }
  return reordered
}

export function applyDeskDelta(base: Desk, change: DeskDelta): Desk | undefined {
  const tasks = mergeList(base.tasks, change.tasks)
  const agents = mergeList(base.agents, change.agents)
  const projects = mergeList(base.projects, change.projects)
  const crews = mergeList(base.crews ?? [], change.crews)
  if (!tasks || !agents || !projects || !crews) return
  return { ...(change.metadata ?? deskMetadata(base)), tasks, agents, projects, crews }
}
