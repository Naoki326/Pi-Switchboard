import type { PresetInfo } from './choices.ts'

export interface Crew {
  id: number
  revision: number
  name: string
  leadId: number
  members: { agentId: number; duty: string }[]
  habit: string
}

export interface ProjectResource {
  id: number
  revision: number
  path: string
}

export interface Project {
  defaultCrewId?: number | null
  id: number
  name: string
  resources: ProjectResource[]
  path?: string
}

export interface Model {
  provider: string
  model: string
}

export interface Agent extends Model {
  presets?: PresetInfo[]
  defaultPresetId?: string | null
  id: number
  name: string
  role: string
}

export interface Approval {
  id: string
  mailId?: number
  topicId?: number
  description?: string
  source: string
  server: string
  tool: string
  args: Record<string, unknown>
}

export interface Desk {
  crews?: Crew[]
  approvals?: Approval[]
  codexFastProviders?: string[]
  extensionHost?: boolean
  extensionPrompts?: import('./extension-dialogs.ts').ExtensionPrompt[]
  extensionCatalog?: string
  practice?: 'available' | 'active'
  lab: boolean
  projects: Project[]
  agents: Agent[]
  tasks: Task[]
}

export interface BoardEntry {
  id: number
  taskId: number
  kind: 'note' | 'decision' | 'question'
  author: string
  agentId: number | null
  runId: string | null
  text: string
  createdAt: string
  answer: string | null
  answeredAt: string | null
  remainingQuestion?: string | null
  requirementChoices?: import('./requirement-answers.ts').RequirementChoice[]
  requirementDecision?: number | null
  requirementKey?: string
  environmentResolvedAt?: string | null
  developmentProjectId?: number | null
  continuationId: string | null
}

export interface TeamChange {
  presetId?: string | null
  id: number
  kind: 'transfer' | 'join' | 'leave'
  agentId: number | null
  name: string
  note: string
  createdAt: string
}

export interface CodeStart {
  taskId: number
  runId: string
  tree: string
}

export interface Acceptance {
  checks?: import('./requirement-checks.ts').RequirementCheck[]
  id: number
  taskId: number
  cycle: number
  runId: string | null
  revision: string | null
  actor: string | null
  acceptedAt: string
  conclusion: '通过'
}

export interface RequirementVersion { id: string; text: string }

export interface ReviewInput {
  runId: string
  requirementId?: string
  requirement: string
  decision: 'full' | 'part' | 'supplement' | 'replace'
  paths?: string[]
  content?: string
  purpose?: string
  evidence: string
}

export interface OverallCheck {
  requirementId?: string
  requirement: string
  evidence?: string
  gap?: string
  documents?: { path: string; excerpt: string; verifiedTree?: string }[]
}

export interface OverallDelivery {
  items: RequirementVersion[]
  candidateId?: string
  requirements: string[]
  reviewIds: number[]
  checks: OverallCheck[]
  gaps: string[]
}

export interface ChildReview extends ReviewInput {
  paths: string[]
  needsReview: string | null
  id: number
  parentTaskId: number
  cycle: number
  childTaskId: number
  childCycle: number
  revision: string | null
  reviewer: string
  reviewerRunId: string | null
  createdAt: string
}

export interface Candidate {
  historical?: boolean
  items: RequirementVersion[]
  id: string
  cycle?: number
  workRevision?: number
  createdAt: string
  requirements: string[]
  reviewIds: number[]
  verification?: { command: string; code: number; output: string }
  inputs: (CodeStart & { base: string; predecessor?: string; startCandidateId?: string; paths: string[]; reviewIds: number[] })[]
  base?: string
  tree?: string
  files?: string[]
  problem?: string
}

export interface Task {
  completion?: import('./completion.ts').Completion
  closedAt?: string | null
  workRevision?: number
  startingRunId?: string | null
  advanceRunId?: string | null
  crew?: Crew
  candidates?: Candidate[]
  requirements?: import('./requirements.ts').Requirement[]
  plans?: import('./work-plan.ts').PlanSummary[]
  planOrigin?: { sourceId: number; promotedRun: string | null; executor: string | null }
  overall?: { items: RequirementVersion[]; requirements: string[]; reviews: ChildReview[]; reviewIds: number[] }
  separateAcceptance?: boolean
  dependencies?: import('./dependencies.ts').Dependency[]
  questionRefs?: Pick<BoardEntry, 'id' | 'taskId' | 'text' | 'answer' | 'runId'>[]
  parentTaskId?: number | null
  internalOf?: number | null
  internal?: (RunQueue & { runId: string; agent: string; label: string; startedAt: string; sourceTaskId?: number; artifact?: boolean })[]
  codexFast?: boolean
  extensionStatus?: string[]
  extensionFlags?: Record<string, boolean>
  advanceProject?: { id: number; name: string }
  cycle: number
  acceptances: Acceptance[]
  startFrom?: CodeStart
  candidateStart?: { id: string; tree: string }
  startDetached?: boolean
  presetId?: string | null
  workflowStatus?: string | null
  workflowRetryRunId?: string | null
  workflowRunId?: string | null
  ownerAgentId: number | null
  participantIds: number[]
  teamChanges: TeamChange[]
  board: BoardEntry[]
  consultations: {
    modelQueued?: boolean
    id: number
    runId: string
    fromName: string
    agentId: number
    toName: string
    status: RunSummary['status'] | 'queued'
    createdAt: string
  }[]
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
  canceledAt: string | null
  archivedAt: string | null
  runs: RunSummary[]
  reviews: RunSummary[]
}

export interface Activity {
  id: number
  tool: string
  path: string
  detail: string
  result: string
  startedAt: string
  endedAt: string | null
  failed: number
  exitCode: number | null
}

export interface Revision {
  commit?: string
  root: string
  base: string
  tree: string
  files: string[]
  patch: string
}

export interface Run extends RunSummary {
  evidence: string
  available: boolean
}

export interface GitTarget {
  repo: string
  branch: string
  steward: string
}

export interface GitRelease extends GitTarget {
  commit: string
  base: string
  state: 'pending' | 'running' | 'pushed' | 'failed'
  pushed: boolean
  message: string
  issue?: number
  tag?: string
}

export interface ServiceVersion {
  version: string
  releaseId: string
  taskId: number
  switchedAt: string
  previousId?: string
  unchangedFrom?: { taskId: number; switchedAt: string }
}

export interface CandidatePreview {
  head: string
  target: string
  files: string[]
  conflict?: string
}

export interface Release {
  verification?: { candidateId: string; head: string; target: string; command: string; code: number; output: string }
  service?: ServiceVersion
  relation?: 'current' | 'older' | 'newer' | 'unknown'
  affectedTasks?: number[]
  rollbackId?: string
  git?: GitRelease
  id: string
  revision: string
  status: 'queued' | 'checking' | 'switching' | 'conflict' | 'succeeded' | 'failed' | 'rolled_back'
  message: string
  updatedAt: string
}

export type FeedbackItem = { issue: string } & (
  | { status: 'pending' }
  | { status: 'verified' | 'modified' | 'blocked'; runId: string; evidence: string; next?: string }
  | { status: 'unchanged'; runId: string; evidence: string; impact: string; recommendation: string }
)

export interface FeedbackAttempt {
  id: string
  passage?: { runId: string; part: 'output' | 'evidence'; start: number; excerpt: string }
  anchor?: import('./artifacts/contract.ts').Anchor
  anchorTitle?: string
  ownerChangeId?: number | null
  confirmedActions?: string | null
  owner: string
  ownerAgentId: number | null
  checkRunId?: string
  pending?: FeedbackAttempt['response']
  checked?: string
  gap?: string
  response?: { items?: FeedbackItem[] } & (
    { kind: 'revision' | 'report'; evidence: string } |
    { kind: 'unchanged'; evidence: string; impact: string; recommendation: string })
}

export type RunQueue = Pick<RunSummary, 'slot' | 'modelQueued' | 'exclusive'> & { status: string }

export interface RunSummary {
  method?: import('./method-catalog.ts').MethodChoice & { invoke: boolean }
  investment?: import('./investment.ts').Investment
  exclusive?: string[]
  modelQueued?: boolean
  workRevision?: number
  completion?: import('./completion.ts').Completion
  submission?: import('./submissions.ts').Submission
  slot?: { queued: boolean; position?: number; lastProgressAt: string; busy: number; limit: number }
  supervision?: { state: 'retry' | 'blocked' | 'waiting' | 'resumed'; detail: string; dueAt?: string }
  requirementReceipts?: import('./requirements.ts').RequirementReceipt[]
  feedback?: FeedbackAttempt
  overall?: OverallDelivery
  documentGaps?: number | null
  deliveryCommit?: string
  gitTarget?: GitTarget
  cycle: number
  releasable?: boolean
  release?: Release
  releases?: Release[]
  runningService?: ServiceVersion
  agentDeleted?: boolean
  presetId?: string | null
  presetName?: string | null
  access: 'develop' | 'inspect' | null
  revision: string | null
  rejectedAt: string | null
  autonomous: boolean
  assignment: string | null
  nextStep: string | null
  resumedFrom: string | null
  transferId: number | null
  parentRunId: string | null
  replyTo: number | null
  consultants: Agent[]
  collaborate: boolean
  agentId: number | null
  role: string | null
  provider: string | null
  model: string | null
  cwd: string | null
  isolatedAcceptance?: boolean
  resourceId?: number | null
  resourceRevision?: number | null
  inputTree?: string | null
  sourceProjectId?: number | null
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
  sessionFrom?: string | null
  sessionMode?: 'resume' | 'fork' | 'separate' | 'rebuild' | null
  recovery?: string | null
  promptDeliveryState?: 'unsent' | 'unknown' | 'received' | null
  retryOf?: string | null
}
