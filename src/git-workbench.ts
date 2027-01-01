// Shared, serializable data for the registered project's Git workbench.
export interface Worktree {
  path: string
  branch: string | null
  head: string | null
  changes: number | null
  identity?: string
  locked?: boolean
  unavailable?: boolean
}

export interface GitCommit {
  id: string
  parents: string[]
  title: string
  author: string
  date: string
}

export interface GitRef {
  kind: 'local' | 'remote' | 'tag'
  name: string
  id: string
}

export interface GitChange {
  path: string
  index: string
  worktree: string
}

export interface GitSnapshot {
  trees: Worktree[]
  active: Worktree
  log: GitCommit[]
  refs: GitRef[]
  changes: GitChange[]
  more: boolean
  focus?: string
}

export type GitGroup = 'unstaged' | 'staged' | 'untracked' | 'history'
export interface GitFile {
  path: string
  status: string
  group: GitGroup
}
export interface GitPatch {
  patch: string
  binary: boolean
  masked?: boolean
}

export type Git = (args: string[], failure?: string, input?: string) => Promise<string>
export class Refusal extends Error {}
export function reject(message: string): never { throw new Refusal(message) }
