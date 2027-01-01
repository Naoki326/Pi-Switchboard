import type { DatabaseSync } from 'node:sqlite'
import { Type, type Static } from 'typebox'
import { schema as brief, type HandoffHost, type prepareHandoff } from './handoff.ts'
import { digest } from './mail-control.ts'
import type { Mail } from './mail.ts'

const strict = { additionalProperties: false }
const text = Type.String({ pattern: '\\S', maxLength: 600 })
export const disposition = {
  scope: text,
  action: Type.Union([
    Type.Object({ kind: Type.Literal('discuss') }, strict),
    Type.Object({ kind: Type.Literal('create'), brief }, strict),
  ]),
}
type Action = Static<typeof disposition.action>
export type Disposition = {
  scope: string; kind: Action['kind']; message: string; taskId?: number; runId?: string
}

export function installDispositions(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS mail_dispositions (
    mailId INTEGER NOT NULL REFERENCES mail, scope TEXT NOT NULL, signature TEXT NOT NULL,
    taskId INTEGER REFERENCES tasks, runId TEXT REFERENCES runs, receipt TEXT NOT NULL,
    PRIMARY KEY(mailId,scope)
  ) STRICT`)
}

export function mailScopes(db: DatabaseSync, host: HandoffHost, handoff: ReturnType<typeof prepareHandoff>, mail: Mail, branch: Mail[]) {
  let source = mail
  for (const prior of branch) {
    if (db.prepare('SELECT requestId FROM mail WHERE id=?').get(source.id)?.requestId !== 'continue-mail:' + prior.id) break
    source = prior
  }
  const direct = source.question.replace(/^\s*>.*$/gm, '').replace(/```[\s\S]*?```|`[^`]*`|“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/g, '')
  function dispose({ scope, action }: { scope: string; action: Action }) {
    scope = scope.trim()
    if (!direct.includes(scope)) throw Error('范围必须逐字摘自当前用户原信，不得取自引用、历史答复或附件')
    let launch: (() => void) | undefined
    const result = host.transaction(() => {
      const signature = digest(action)
      const rows = db.prepare('SELECT scope,signature,receipt FROM mail_dispositions WHERE mailId=?').all(source.id)
      for (const row of rows) {
        if (row.scope === scope && row.signature === signature) return JSON.parse(String(row.receipt)) as Disposition
        if (scope.includes(String(row.scope)) || String(row.scope).includes(scope)) throw Error('该范围已有处置，请重读回执')
      }
      const receipt: Disposition = { scope, kind: action.kind, message: '仅答复，未改工作' }
      if (action.kind === 'create') {
        const { brief, owner } = handoff.prepare(action.brief)
        const start = brief.mode === 'start'
        const created = host.create(`${source.id}:${digest(scope)}`, brief, start)
        launch = created.launch
        receipt.taskId = created.taskId
        receipt.runId = created.runId
        receipt.message = `${brief.goal} · ${start ? owner + '负责' : '仅建档'}`
      }
      db.prepare('INSERT INTO mail_dispositions VALUES (?,?,?,?,?,?)')
        .run(source.id, scope, signature, receipt.taskId ?? null, receipt.runId ?? null, JSON.stringify(receipt))
      return receipt
    })
    launch?.()
    return result
  }
  return { dispose, source }
}
