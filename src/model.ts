export interface Task {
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
