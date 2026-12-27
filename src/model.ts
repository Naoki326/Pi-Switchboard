export interface Task {
  id: number
  goal: string
  creator: string
  owner: string
  createdAt: string
  archivedAt: string | null
  runs: never[]
}
