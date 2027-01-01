import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Type, type Static } from 'typebox'
import { Value } from 'typebox/value'
import { historicalDeliveries } from './historical-deliveries.ts'

// PR00: fixture.json ends at the first question. The creation time comes from audit.json.
const digest = 'a382364b8704c310fcefd5270a98dbe675d5ebdc49998d9a647ef5d0a47974fd'
const created = '2026-12-31T07:43:29.095Z'
const cut = Date.parse('2027-01-01T01:53:46.177Z')
const children = [8, 9, 10, 11, 12, 13, 14, 15, 16]
const common = { t: Type.Integer(), task: Type.Integer(), key: Type.String(), ref: Type.String() }
const replay = Type.Object({
  root: Type.Literal(7), owner: Type.Literal(1), children: Type.Array(Type.Integer()), cut: Type.Literal(cut),
  events: Type.Array(Type.Union([
    Type.Object({ ...common, kind: Type.Literal('run'), actor: Type.Integer(), source: Type.Integer(),
      mode: Type.Union([Type.Literal('direct'), Type.Literal('history'), Type.Literal('internal')]),
      value: Type.Union([Type.Literal('succeeded'), Type.Literal('failed'), Type.Literal('stopped')]) }),
    Type.Object({ ...common, kind: Type.Literal('note'), value: Type.Tuple([Type.Integer(), Type.Integer()]) }),
    Type.Object({ ...common, kind: Type.Literal('editorial'), value: Type.Literal('signed'), run: Type.String() }),
    Type.Object({ ...common, kind: Type.Literal('editorial'), value: Type.Literal('isolated') }),
    Type.Object({ ...common, kind: Type.Literal('technical'), value: Type.Literal('bound') }),
    Type.Object({ ...common, kind: Type.Literal('selection'), value: Type.Literal('adopted') }),
    Type.Object({ ...common, kind: Type.Literal('voice'), value: Type.Literal('done') }),
    Type.Object({ ...common, kind: Type.Literal('receipt'), value: Type.Literal('received') }),
    Type.Object({ ...common, kind: Type.Literal('hold'), value: Type.Union([Type.Literal('unclaimed'), Type.Literal('unknown-return')]), run: Type.String() }),
  ])),
})
export type OwnerReplay = Static<typeof replay>
export type OwnerEvent = OwnerReplay['events'][number]
type ReplayRun = Extract<OwnerEvent, { kind: 'run' }>

// A receipt references a short key (receipt.key or event.run), never the original full ID.
export function ownerRunId(key: string) {
  const hex = createHash('sha256').update('owner-fixture:' + key).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

// Public analogue. Match the audit counts, not individual private records or missing business facts.
function synthetic(): OwnerReplay {
  const events: OwnerEvent[] = []
  const start = Date.parse(created)
  let serial = 0
  function run(task: number, actor: number, t: number, mode: ReplayRun['mode'] = 'direct',
    value: ReplayRun['value'] = 'succeeded', source = task) {
    const key = `sample-${++serial}`
    const row: ReplayRun = { t, task, kind: 'run', key, value, ref: 'run:' + key, actor, source, mode }
    events.push(row)
    return row
  }
  const edits: ReplayRun[] = []
  // Successful owner and editorial attempts per line, including retries.
  for (const [i, [owner, edit]] of [[82, 65], [85, 69], [80, 66], [81, 70], [85, 67], [79, 68]].entries()) {
    for (let j = 0; j < owner; j++) run(8 + i, 1, start + (j + 1) * 110000 + i)
    for (let j = 0; j < edit; j++) edits.push(run(8 + i, 4, start + (j + 1) * 130000 + i))
  }
  run(11, 1, start + 1000000, 'direct', 'stopped')
  run(13, 1, start + 2000000, 'direct', 'failed')
  for (let i = 0; i < 7; i++) run(14, 1, start + (i + 1) * 600000)
  for (let i = 0; i < 8; i++) {
    const { t } = run(15, 4, start + (i + 1) * 900000)
    events.push({ t: t + 1, task: 15, kind: 'technical', key: String(48 + i), value: 'bound', ref: `cut-${48 + i}` })
  }
  const isolated = new Set([82, 120, 121, 124, 132, 138, 175, 212, 249, 265, 267, 279, 303, 309])
  edits.sort((a, b) => a.t - b.t)
  let signed = 0
  for (let n = 48; n <= 319; n++) {
    const t = n === 315 ? Date.parse('2026-12-31T10:33:07.321Z') : start + (n - 47) * 37000
    const key = String(n)
    if (isolated.has(n)) events.push({ t, task: 7, kind: 'editorial', key, value: 'isolated', ref: `blocked-${n}` })
    else {
      const edit = edits[signed++]
      events.push({ t: Math.max(t, edit.t + 1), task: edit.task, kind: 'editorial', key,
        value: 'signed', ref: `signed-${n}/ledger:${signed}`, run: edit.key })
    }
  }
  for (const [id, time, passed, held] of [
    [17, '08:13:30', 65, 1], [26, '08:28:30', 8, 2], [55, '10:33:08', 185, 11],
  ] as const) {
    events.push({ t: Date.parse(`2026-12-31T${time}Z`), task: 7, kind: 'note', key: String(id),
      value: [passed, held], ref: `board:${id}` })
  }

  const minute = 60000
  const receipts: ReplayRun[] = []
  for (let i = 0; i < 68; i++) {
    const actor = i === 0 ? 4 : i <= 14 ? 5 : i <= 23 ? 2 : i <= 26 ? 1 : 7
    const t = cut - (i < 46 ? 240 - 4 * i : 59 - (i - 46)) * minute
    const r = run(16, actor, t, 'history', i === 44 || i === 55 ? 'failed' : 'succeeded', 17 + i)
    // A returned item can be rejected. One receipt belongs to a failed history run.
    if (actor === 7 && i !== 27 && i !== 55) receipts.push(r)
  }
  for (let i = 0; i < 11; i++) {
    const failed = i === 4 || i === 5
    const r = run(16, i < 2 ? 1 : i < 4 ? 2 : 7, cut - (21 - i) * minute, 'internal', failed ? 'failed' : 'succeeded')
    if (failed) events.push({ t: cut - 10 * minute, task: 16, kind: 'hold', key: `${i}-1`,
      value: i === 4 ? 'unclaimed' : 'unknown-return', ref: `internal:${i === 4 ? 6 : 8}`, run: r.key })
    else if (r.actor === 7) receipts.push(r)
  }
  for (const [i, r] of receipts.entries()) events.push({ t: r.t + 1000, task: 16, kind: 'receipt', key: r.key,
    value: 'received', ref: `receipt:${i < 39 ? 'sample' : 'r3'}/${i + 1}-1` })
  for (let i = 0; i < 26; i++) {
    const key = `${1 + i % 14}-${1 + Math.floor(i / 14)}`
    events.push({ t: cut - (145 - 5 * i) * minute, task: 16, kind: 'selection', key, value: 'adopted', ref: `accepted:${key}` })
  }
  for (const n of [1, 2]) events.push({ t: cut - (270 - 40 * n) * minute, task: 16, kind: 'voice',
    key: String(500 + n), value: 'done', ref: `ledger:${500 + n}` })
  return { root: 7, owner: 1, children: [...children], cut, events: events.sort((a, b) => a.t - b.t) }
}

export function readOwnerReplay(): OwnerReplay {
  const dir = process.env.OWNER_REPLAY
  let input: unknown
  if (dir === undefined) input = synthetic()
  else {
    const bytes = readFileSync(join(dir, 'fixture.json'))
    assert.equal(createHash('sha256').update(bytes).digest('hex'), digest, 'OWNER_REPLAY fixture.json SHA-256 mismatch')
    input = JSON.parse(bytes.toString('utf8'))
  }
  Value.Assert(replay, input)
  assert.deepEqual(input.children, children)
  const { events } = input
  const runs = events.filter(e => e.kind === 'run')
  assert.equal(events.length, 1350)
  assert.equal(runs.length, 993)
  assert.equal(events.filter(e => e.kind === 'note').length, 3)
  assert.equal(new Set(events.map(e => e.ref)).size, events.length)
  assert.equal(new Set(runs.map(e => ownerRunId(e.key))).size, runs.length)
  assert.ok(events.every(e => e.t <= cut))
  return input
}

function temporaryBoard(dir: string) {
  const root = realpathSync(dir)
  assert.ok(lstatSync(dir).isDirectory() && dirname(root) === realpathSync(tmpdir()), 'Expected temporary launch() directory')
  const file = join(root, 'board.sqlite')
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const stat = lstatSync(file + suffix, { throwIfNoEntry: false })
    if (suffix && !stat) continue
    assert.ok(stat?.isFile() && stat.nlink === 1, 'Expected regular, single-link launch() database files')
  }
  const config = JSON.parse(readFileSync(join(root, 'pi-config', 'models.json'), 'utf8'))
  assert.match(config.providers.lab.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
  assert.ok(lstatSync(join(root, 'requests.jsonl')).isFile(), 'Missing launch() request log')
  return file
}

export function seedOwner(dir: string, size: 'S' | 'L' | 'empty' = 'S'): { taskId: number, agentId: number } {
  assert.ok(size === 'S' || size === 'L' || size === 'empty')
  const file = temporaryBoard(dir)
  const events = size === 'S' ? readOwnerReplay().events : []
  const db = new DatabaseSync(file, { timeout: 3000 })
  try {
    // Keep the lab server's periodic readers unblocked until the large transaction commits.
    if (size === 'L') db.exec('PRAGMA cache_spill=OFF')
    db.exec('BEGIN IMMEDIATE')
    assert.ok(!db.prepare('SELECT 1 FROM tasks UNION ALL SELECT 1 FROM agents UNION ALL SELECT 1 FROM projects LIMIT 1').get(),
      'Expected a fresh launch() database')
    const agent = db.prepare(`INSERT INTO agents(id,name,role,provider,model) VALUES(?,?,?,'lab','scout')`)
    const actors = new Set([1])
    for (const e of events) if (e.kind === 'run') actors.add(e.actor)
    for (const id of actors) agent.run(id, `成员${id}`, id === 1 ? '统筹工作，核对进展。未经要求不得启动制作。' : '核对材料')
    if (db.prepare("SELECT 1 FROM pragma_table_info('projects') WHERE name='path'").get()) {
      db.prepare('INSERT INTO projects(id,name,path) VALUES(1,?,?)').run('样例项目', join(dir + '-samples', '订单看板'))
    } else db.prepare('INSERT INTO projects(id,name) VALUES(1,?)').run('样例项目')
    const task = db.prepare(`INSERT INTO tasks(id,goal,creator,owner,createdAt,projectId,parentTaskId,archivedAt)
      VALUES(?,?,'我','我',?,1,?,?)`)
    task.run(7, '样片制作与编审核对', created, null, null)
    const transfer = db.prepare(`INSERT INTO team_changes(taskId,kind,agentId,name,note,createdAt) VALUES(?,'transfer',1,'成员1','',?)`)
    transfer.run(7, created)
    const add = db.prepare(`INSERT INTO runs(id,taskId,requestId,executor,agentId,role,provider,model,startedAt,endedAt,status)
      SELECT ?,?,?,name,id,role,provider,model,?,?,? FROM agents WHERE id=?`)
    const visible: string[] = []
    if (size === 'L') {
      const label = '核对'.repeat(48)
      for (let child = 8; child < 1008; child++) task.run(child, label + child, created, 7, null)
      task.run(1008, '无关工作', created, null, new Date(cut).toISOString())
      for (let i = 0; i < 110000; i++) {
        const id = ownerRunId(`large-${i}`)
        const time = new Date(cut - 110000 + i).toISOString()
        const failed = i < 10000 && i % 10 === 9
        add.run(id, i < 10000 ? 8 + Math.floor(i / 10) : 1008, id, time, time, failed ? 'failed' : 'succeeded', 1)
        if (!failed) visible.push(id)
      }
    } else if (size === 'S') {
      for (const id of children) task.run(id, `样片工作线${id}`, created, 7, null)
      // Replay README: 09:30:48 UTC+8. Ownership does not attribute earlier dispatches.
      transfer.run(16, '2027-01-01T01:30:48.000Z')
      const history = db.prepare('INSERT INTO internal_history(sourceId,target,runId) VALUES(?,?,?)')
      const internal = db.prepare('INSERT INTO internal_runs(seq,runId,label,fingerprint) VALUES(?,?,?,?)')
      const note = db.prepare(`INSERT INTO board(id,taskId,kind,author,text,createdAt) VALUES(?,?,'note','记录员',?,?)`)
      // Completion order is not submission order. Preserve the two known internal references 6 and 8.
      const sequences = [1, 2, 3, 4, 6, 8, 5, 7, 9, 10, 11]
      let index = 0
      for (const e of events) {
        const at = new Date(e.t).toISOString()
        if (e.kind === 'note') note.run(Number(e.key), e.task, `本轮编审记录：通过 ${e.value[0]}，隔离 ${e.value[1]}`, at)
        if (e.kind !== 'run') continue
        const id = ownerRunId(e.key)
        if (e.mode === 'history') task.run(e.source, `归入记录${e.source}`, created, null, at)
        // Only end times are known. Use the same instant for the required startedAt, not a guessed duration.
        add.run(id, e.source, id, at, at, e.value, e.actor)
        // Imported history was visible on its source task, never as a delivery of the target.
        if (e.mode !== 'internal' && e.value === 'succeeded') visible.push(id)
        if (e.mode === 'history') history.run(e.source, e.task, id)
        if (e.mode === 'internal') {
          const seq = sequences[index++]
          internal.run(seq, id, `内部执行${seq}`, createHash('sha256').update(id).digest('hex'))
        }
      }
    }
    historicalDeliveries(db, visible)
    db.exec('COMMIT')
    return { taskId: 7, agentId: 1 }
  } finally { db.close() }
}
