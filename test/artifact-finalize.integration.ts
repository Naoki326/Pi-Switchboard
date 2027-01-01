import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { launch, temporaryRoot, waitRun } from './fixture.ts'
import type { Run } from '../src/model.ts'
import { prepareArtifact, verifyDraft, finalizeArtifact } from '../src/artifacts/finalize.ts'
import { snapshot } from '../src/artifacts/store.ts'
import { samples } from './artifact-baseline.ts'
import { assertRejectsResourceSchema } from './obsolete-server.ts'

const text = samples()[0].output
const draft = { formatVersion: 1, title: '原文', assets: [],
  sections: [{ id: 'first', title: '第一节', blocks: [{ id: 'body', kind: 'markdown', text }] }] }

async function submit(app: Awaited<ReturnType<typeof launch>>) {
  const { id: agentId } = await app.request('/agents', { name: '编辑', role: '核对原文', provider: 'lab', model: 'scout' })
  const { id } = await app.request('/tasks', { goal: '比较协作框架' })
  return String((await app.request('/tasks/' + id + '/runs', { agentId, requestId: crypto.randomUUID() })).id)
}

// The model also answers after submit_delivery. That request must not reopen the
// workbench database just to find out whether the fixture already staged a draft.
function onFirstReply(prepare: () => Promise<void>) {
  let prepared: Promise<void> | undefined
  return () => prepared ??= prepare()
}

for (const when of ['before','after','normal','invalid']) test('真实服务提交边界 ' + when, { timeout: 30000 }, async t => {
  const dir = temporaryRoot('artifact-final-')
  const crash = when === 'before' || when === 'after'
  writeFileSync(join(dir,'crash-at'), when)
  const prepared = Promise.withResolvers<string>()
  const app = await launch(dir, {
    preload: crash ? new URL('./artifact-crash.ts', import.meta.url) : undefined,
    beforeReply: onFirstReply(async () => {
      try {
        using db = new DatabaseSync(join(dir, 'board.sqlite'), { timeout: 5000 })
        const id = String(db.prepare("SELECT id FROM runs WHERE status='running'").get()!.id)
        if (when === 'invalid') {
          await assert.rejects(prepareArtifact(db,dir,id,undefined,{ ...draft, assets: [{
            id: 'required', digest: 'a'.repeat(64), byteLength: 1, relation: 'work', caption: '原图', mediaType: 'image/png',
          }] }, { required: 'x.png' }), /副本/)
        } else {
          await assert.rejects(prepareArtifact(db,dir,id,undefined,{}))
          await prepareArtifact(db,dir,id,undefined,draft)
        }
        prepared.resolve(id)
      } catch (error) { prepared.reject(error); throw error }
    }),
  })
  let stopped = false
  t.after(async () => { if (!stopped) await app.close() })
  const id = await submit(app)
  assert.equal(await prepared.promise, id)
  if (crash) {
    await t.waitFor(async () => {
      const status = await fetch(app.url + '/api/desk', { signal: AbortSignal.timeout(1500) }).then(() => 'alive', () => 'closed')
      assert.equal(status,'closed')
    }, { timeout: 10000 })
    await assert.rejects(app.close(), new RegExp(when === 'before' ? '81' : '82'))
  } else {
    await waitRun(app,id,r => r.status === (when === 'normal' ? 'succeeded' : 'failed'))
    await app.close()
  }
  stopped = true
  const resumed = await launch(dir)
  t.after(resumed.close)
  const db = new DatabaseSync(join(dir,'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const record = db.prepare('SELECT status,output,error FROM runs WHERE id=?').get(id)!
  const saved = snapshot(db,id)
  const success = when === 'after' || when === 'normal'
  assert.equal(record.status, success ? 'succeeded' : when === 'invalid' ? 'failed' : 'interrupted')
  assert.equal(!!db.prepare('SELECT id FROM deliveries WHERE id=?').get(id), success)
  assert.equal(!!saved, success)
  if (success) {
    assert.equal(saved!.taskId, 1)
    assert.equal(saved!.author, '编辑')
    assert.deepEqual(saved!.draft, draft)
    assert.equal((await resumed.request('/runs/' + id + '/report')).output, record.output)
    assert.notEqual(record.output, text)
  } else if (when === 'invalid') assert.match(String(record.error),/作品未封存/)
})

test('旧表原文保留，阶段说明、提问与待回应意见不封存，同树不同交付独立', async t => {
  const app = await launch()
  t.after(app.close)
  const { id: agent } = await app.request('/agents', { name: '编辑', role: '编辑', provider: 'lab', model: 'scout' })
  await app.request('/tasks', { goal: '核实正文' })
  const { historicalDeliveries } = await import('./historical-deliveries.ts')
  const file = join(app.dir,'board.sqlite')
  const db = new DatabaseSync(file)
  t.after(() => db.close())
  for (const id of ['first','second','stage','question','failed','gap','response','pending','docs','next']) {
    db.prepare(`INSERT INTO runs(id,requestId,taskId,executor,agentId,status,startedAt,revision)
      VALUES(?,?,1,'编辑',?,'running',?,?)`).run(id,id,agent,new Date().toISOString(),'a'.repeat(40))
    await prepareArtifact(db,app.dir,id,undefined,{ ...draft, title: id })
    const ready = await verifyDraft(db,app.dir,id)
    const run = () => {
      db.exec('BEGIN IMMEDIATE')
      db.prepare("UPDATE runs SET status=?,output='核对说明' WHERE id=?").run(id === 'failed' ? 'failed' : 'succeeded',id)
      if (id === 'stage') db.prepare("UPDATE runs SET nextStep='等待' WHERE id=?").run(id)
      if (id === 'question') db.prepare("INSERT INTO board(taskId,runId,kind,author,text,createdAt) VALUES(1,?,'question','编辑','为何',?)").run(id,new Date().toISOString())
      if (id === 'docs') db.prepare("INSERT INTO delivery_documentation VALUES(?,'[]',1)").run(id)
      if (id === 'gap') db.prepare('INSERT INTO overall_deliveries VALUES(?,?)').run(id,JSON.stringify({ gaps: ['未收齐'] }))
      if (id === 'pending' || id === 'response') db.prepare('UPDATE runs SET feedback=? WHERE id=?')
        .run(JSON.stringify(id === 'pending' ? {} : { response: { items: [{ status: 'pending' }] } }),id)
      // The old view included incomplete responses and gaps. Finalization must still reject them.
      if (['first','second','gap','response','docs','next'].includes(id)) historicalDeliveries(db, [id])
      finalizeArtifact(db,id,ready)
    }
    run()
    db.exec('ROLLBACK')
    assert.equal(snapshot(db,id), undefined)
    run()
    finalizeArtifact(db,id,ready)
    if (id === 'first') assert.throws(() => finalizeArtifact(db,id,{ ...ready!, digest: '0'.repeat(64) }), /另一份/)
    db.exec('COMMIT')
    assert.equal(snapshot(db,id)?.draft.title, ['first','second','next'].includes(id) ? id : undefined)
  }
  const other = new DatabaseSync(file, { timeout: 10 })
  db.exec('BEGIN IMMEDIATE')
  try { assert.throws(() => other.exec('BEGIN IMMEDIATE'), /locked/) } finally { db.exec('ROLLBACK'); other.close() }
  assert.equal(db.prepare('SELECT count(*) n FROM artifacts').get()!.n,3)
})

test('由主干实例建库，新版保留说明并明确提交新稿，旧实例拒绝不兼容副本', { skip: !process.env.ARTIFACT_MAIN, timeout: 30000 }, async t => {
  const previous = pathToFileURL(resolve(process.env.ARTIFACT_MAIN!, 'test/fixture.ts'))
  const old: typeof launch = (await import(previous.href)).launch
  let report: Run, added: Run
  const original = await old()
  const dir = original.dir
  try {
    const initial = await submit(original)
    report = await waitRun(original,initial,r => r.status === 'succeeded')
  } finally { await original.close() }
  const upgraded = await launch(dir, {
    beforeReply: onFirstReply(async () => {
      using db = new DatabaseSync(join(dir, 'board.sqlite'), { timeout: 5000 })
      const id = String(db.prepare("SELECT id FROM runs WHERE status='running'").get()!.id)
      await prepareArtifact(db,dir,id,undefined,draft)
    }),
  })
  try {
    const id = (await upgraded.request('/tasks/1/runs',{ agentId: 1, requestId: crypto.randomUUID() })).id
    added = await waitRun(upgraded,id,r => r.status === 'succeeded')
  } finally { await upgraded.close() }
  const copy = temporaryRoot('obsolete-artifact-')
  const dbCopy = new DatabaseSync(join(dir, 'board.sqlite'))
  try { dbCopy.prepare('VACUUM INTO ?').run(join(copy, 'board.sqlite')) } finally { dbCopy.close() }
  assertRejectsResourceSchema(resolve(process.env.ARTIFACT_MAIN!), copy)
  const back = await launch(dir)
  t.after(back.close)
  const [task] = await back.request('/tasks')
  assert.deepEqual(task.runs.map((r: { submission: { kind: string } }) => r.submission.kind), ['formal', 'historical'])
  for (const row of [report,added]) assert.equal((await back.request('/runs/' + row.id + '/report')).output, row.output)
  const db = new DatabaseSync(join(dir,'board.sqlite'), { readOnly: true })
  t.after(() => db.close())
  assert.equal(added.promptDeliveryState, 'received')
  const receipt = db.prepare('SELECT sessionId,messageId FROM run_input_receipts WHERE runId=?').get(added.id)
  assert.ok(receipt?.messageId)
  assert.equal(receipt.sessionId, added.sessionId)
  assert.equal(snapshot(db,report.id),undefined)
  assert.deepEqual(snapshot(db,added.id)?.draft,draft)
})
