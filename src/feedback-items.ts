import type { FeedbackItem, RunSummary } from './model.ts'

export function remainingItems(run: Pick<RunSummary, 'feedback'>) {
  return run.feedback?.response?.items?.filter(i => i.status === 'pending' || i.status === 'blocked' || i.status === 'modified') ?? []
}

export function outstandingFeedback(run: Pick<RunSummary, 'feedback' | 'submission' | 'rejectedAt'>) {
  if (!run.feedback?.response || !run.submission) return []
  if (run.rejectedAt) return ['此版已退回，请按原意见返修并重新核对']
  const items = remainingItems(run)
  return items.length ? items.map(i => i.issue) : run.submission.gaps
}

export function opinionItems(question: string): FeedbackItem[] | undefined {
  const split = (separator: string) => question.split(separator).map(s => s.trim()).filter(Boolean)
  const lines = split('\n')
  const issues = lines.length > 1 ? lines : split('、')
  if (issues.length > 1) return issues.map(issue => ({ issue, status: 'pending' }))
}
