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
  archivedAt: string | null
  runs: Run[]
}

export interface Run {
  id: string
  taskId: number
  question: string | null
  executor: string
  startedAt: string
  endedAt: string | null
  status: 'running' | 'succeeded' | 'failed' | 'stopped' | 'interrupted'
  output: string
  evidence: string
  error: string | null
  sessionId: string | null
  available: boolean
}
