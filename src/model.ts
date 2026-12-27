export interface Project {
  id: number
  name: string
  path: string
}

export interface Model {
  provider: string
  model: string
}

export interface Agent extends Model {
  id: number
  name: string
  role: string
}

export interface Desk {
  lab: boolean
  projects: Project[]
  agents: Agent[]
  tasks: Task[]
}

export interface Task {
  projectId: number | null
  agentId: number | null
  context: string
  criteria: string
  priority: '高' | '普通' | '低'
  id: number
  goal: string
  creator: string
  owner: string
  createdAt: string
  acceptedAt: string | null
  acceptedRunId: string | null
  archivedAt: string | null
  runs: RunSummary[]
}

export interface Activity {
  id: number
  tool: 'ls' | 'read' | 'grep' | 'note'
  path: string
  detail: string
  result: string
  startedAt: string
  endedAt: string | null
  failed: number
}

export interface Run extends RunSummary {
  evidence: string
  available: boolean
}

export interface RunSummary {
  agentId: number | null
  role: string | null
  provider: string | null
  model: string | null
  cwd: string | null
  lastActivity: string | null
  id: string
  taskId: number
  question: string | null
  sourceRunId: string | null
  executor: string
  startedAt: string
  endedAt: string | null
  status: 'running' | 'succeeded' | 'failed' | 'stopped' | 'interrupted'
  output: string
  error: string | null
  sessionId: string | null
}
