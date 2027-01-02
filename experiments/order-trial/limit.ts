import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import type { Task } from '../../src/model.ts'
import { cancellationTarget } from '../../src/task-state.ts'

export type TrialLimit = { deadline: number; maxAttempts: number }
const stopGrace = 10_000

export function trialPreload(model: string, { deadline }: TrialLimit) {
  return new URL('data:text/javascript,' + encodeURIComponent(`
    process.env.SWITCHBOARD_LAB_MODEL = ${JSON.stringify(model)};
    setTimeout(() => process.exit(124), Math.max(1, ${deadline + stopGrace} - Date.now())).unref();
  `))
}

export function armBudget(dir: string, { deadline, maxAttempts }: TrialLimit) {
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { timeout: 1000 })
  try {
    db.exec(`CREATE TRIGGER order_trial_budget BEFORE INSERT ON outbound_attempts
      BEGIN
        SELECT CASE WHEN CAST(unixepoch('subsec') * 1000 AS INTEGER) >= ${deadline}
          THEN RAISE(ABORT, 'order trial deadline') END;
        SELECT CASE WHEN (SELECT count(*) FROM outbound_attempts) >= ${maxAttempts}
          THEN RAISE(ABORT, 'order trial attempt budget exhausted') END;
      END`)
  } finally { db.close() }
}

export function readBudget(dir: string, { deadline, maxAttempts }: TrialLimit) {
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { readOnly: true })
  try {
    const states = db.prepare('SELECT state, count(*) AS count FROM outbound_attempts GROUP BY state ORDER BY state').all()
    return { deadline, maxAttempts, attempts: states.reduce((sum, row) => sum + Number(row.count), 0), states }
  } finally { db.close() }
}

export function workbenchRequest(url: string, signal: AbortSignal) {
  return async (path: string, body?: object) => {
    const response = await fetch(url + '/api' + path, { signal, redirect: 'error', ...body && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    } })
    if (!response.ok) throw Error(`工作台 ${path} 返回 ${response.status}`)
    return response.json()
  }
}

export async function stopTrial(url: string, taskId: number) {
  const signal = AbortSignal.timeout(7000)
  const request = workbenchRequest(url, signal)
  const current = async () => (await request('/tasks') as Task[]).find(task => task.id === taskId)
  const task = await current()
  if (!task) throw Error('找不到待停止的试验工作')
  if (!task.canceledAt) await request(`/tasks/${taskId}/cancel`, cancellationTarget(task))
  for (;;) {
    const stopped = await current()
    if (stopped?.canceledAt && ![...stopped.runs, ...stopped.reviews].some(run => run.status === 'running')) return
    await wait(100, undefined, { signal })
  }
}
