import type { FeedbackItem, RunSummary } from './model.ts'

export function remainingItems(run: Pick<RunSummary, 'feedback'>) {
  return run.feedback?.response?.items?.filter(i => i.status === 'pending' || i.status === 'blocked' || i.status === 'modified') ?? []
}

export function opinionItems(question: string): FeedbackItem[] | undefined {
  const split = (separator: string) => question.split(separator).map(s => s.trim()).filter(Boolean)
  const lines = split('\n')
  const issues = lines.length > 1 ? lines : split('、')
  if (issues.length > 1) return issues.map(issue => ({ issue, status: 'pending' }))
}
