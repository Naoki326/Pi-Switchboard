import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { readOutcomes, type OutcomeBatch } from '../src/outcome-receipts.ts'
import { productionRows, requestCount, times } from './owner-dialog.ts'
import { receiptSource, replayBatch, replayLab } from './owner-receipt-fixture.ts'
import { launch, temporaryRoot } from './fixture.ts'
import { seedOwner } from './owner-fixture.ts'

test('isolated host accepts finance and replay evidence without starting work, survives a mid-batch abort and restart', { timeout: 30000 }, async () => {
  const { app, at, post, start } = await replayLab()
  const { dir, url } = app
  const db = new DatabaseSync(join(dir, 'board.sqlite'), { timeout: 3000 })
  const before = productionRows(dir)
  const sample = replayBatch(true)
  const finance: OutcomeBatch = { source: 'sample', rootId: 7, projectId: 1, coverage: 'complete', watermark: 2,
    events: ['导出失败', '已重试', '已替换'].map((status, i) => ({ kind: '财务导出', status, taskId: 7,
      objectId: 'invoice', revision: i === 2 ? 'v2' : 'v1', sequence: i, at: Date.parse(times[0]),
      eventId: `invoice-${i}`, ref: `export:${i}`, exception: i === 0 })) }
  const next = { ...finance, watermark: 3, events: finance.events.map(e => ({ ...e, objectId: 'audit', eventId: 'next-' + e.eventId })) }
  const read = (i = 1) => readOutcomes(db, 7, Date.parse(times[i]))
  try {
    try {
      assert.equal((await post(url, sample)).inserted, 356)
      at(times[1])
      assert.equal((await post(url, finance)).inserted, 3)
      for (const batch of [finance, sample]) assert.equal((await post(url, batch)).inserted, 0)
      assert.equal(read(0).events.length, 356)
      assert.deepEqual(read().batches.map(b => b.receivedAt), times.slice(0, 2).map(Date.parse))
      assert.deepEqual(read().events.map(e => e.ref).sort(), [...sample.events, ...finance.events].map(e => e.ref).sort())
      db.exec(`CREATE TRIGGER stop_batch BEFORE INSERT ON outcome_receipts WHEN NEW.eventId='next-invoice-1'
        BEGIN SELECT RAISE(ABORT,'test interruption'); END`)
      await assert.rejects(post(url, next), /test interruption/)
      assert.equal(read().batches.length, 2)
      assert.equal(read().events.length, 359)
      assert.deepEqual(productionRows(dir), { ...before, outcome_receipts: 359 })
      assert.equal(requestCount(dir), 0)
    } finally { await app.close() }
    db.exec('DROP TRIGGER stop_batch')
    const restarted = await start()
    try {
      assert.equal(read().events.length, 359)
      assert.equal(read().batches.length, 2)
      assert.equal((await post(restarted.url, sample)).inserted, 0)
      assert.equal((await post(restarted.url, next)).inserted, 3)
      assert.equal(read().events.length, 362)
      assert.equal(read().batches.length, 3)
      assert.deepEqual(productionRows(dir), { ...before, outcome_receipts: 362 })
      assert.equal(requestCount(dir), 0)
    } finally { await restarted.close() }
  } finally { db.close() }
})

// OUTCOME_BASE=b5b25ad node --test test/outcome-receipts.integration.ts
// Resolve changed host modules in memory. Both sides include the same preload and git reads.
const base = process.env.OUTCOME_BASE
test('upgrade, 100-event transactions, rollback and restart on the same board', { skip: !base, timeout: 90000 }, async () => {
  assert.match(base!, /^[a-f0-9]{7,40}$/)
  const dir = temporaryRoot('outcome-perf-')
  const post = receiptSource(dir, 7, 1)
  const boot = async (old: boolean) => {
    const code = `import { registerHooks } from 'node:module'
      import { execFileSync } from 'node:child_process'
      import { DatabaseSync } from 'node:sqlite'
      import { ServerResponse } from 'node:http'
      if (process.env.SWITCHBOARD_LAB !== '1') throw Error('lab only')
      const git=(...args)=>execFileSync('git',args,{timeout:3000,encoding:'utf8'})
      const paths=git('diff','--name-only','--diff-filter=M','${base}','--','src').trim().split('\\n').filter(Boolean)
      const modules = new Map(paths.map(path => [path,git('show','${base}:'+path)]))
      registerHooks({ load(url,ctx,next) {
        for (const [path,source] of modules) if (${old} && url.endsWith('/'+path))
          return {shortCircuit:true,source,format:'module-typescript'}
        return next(url,ctx)
      }})
      const exec = DatabaseSync.prototype.exec
      let start, ms
      DatabaseSync.prototype.exec = function(sql) {
        if(sql==='BEGIN IMMEDIATE') start=performance.now()
        const result=exec.call(this,sql)
        if(sql==='COMMIT') ms=performance.now()-start
        return result
      }
      const stringify=JSON.stringify
      const end=ServerResponse.prototype.end
      ServerResponse.prototype.end=function(body,...args){
        if(this.req.url==='/api/outcome-receipts' && this.statusCode===200){
          body=stringify({...JSON.parse(body),ms,rss:process.resourceUsage().maxRSS})
          this.setHeader('Content-Length',Buffer.byteLength(body))
        }
        return end.call(this,body,...args)
      }`
    const start = performance.now()
    const app = await launch(dir, { preload: new URL('data:text/javascript,' + encodeURIComponent(code)) })
    return { ...app, elapsed: performance.now() - start }
  }
  const initial = await boot(true)
  try { seedOwner(dir, 'empty') } finally { await initial.close() }
  assert.equal(productionRows(dir).outcome_receipts, undefined)
  const host = await boot(false)
  let watermark = 0
  function packet(): OutcomeBatch {
    watermark++
    return { source: 'sample', rootId: 7, projectId: 1, coverage: 'partial', watermark,
      events: Array.from({ length: 100 }, (_, i) => ({ eventId: `event-${watermark}-${i}`, objectId: `${watermark}-${i}`,
        revision: 'r1', taskId: 7, kind: '导出', status: '已核对', ref: `export:${watermark}-${i}`, at: 1000, sequence: 1 })) }
  }
  let last = packet()
  try {
    for (let i = 0; i < 100; i++) {
      if (i) last = packet()
      assert.equal((await post(host.url, last)).inserted, 100)
    }
    assert.equal((await post(host.url, last)).inserted, 0)
  } finally { await host.close() }
  assert.equal(productionRows(dir).outcome_receipts, 10000)
  const p = (values: number[], q = .95) => values.toSorted((a,b) => a-b)[Math.ceil(q * values.length)-1]
  const startup = { old: [] as number[], current: [] as number[] }
  const general = new Map<string, number[]>()
  for (let round = -3; round < 7; round++) {
    for (const old of [true, false]) {
      const app = await boot(old)
      try {
        if (round >= 0) startup[old ? 'old' : 'current'].push(app.elapsed)
        assert.equal((await app.request('/tasks'))[0].id, 7)
        assert.equal(productionRows(dir).outcome_receipts, 10000)
        if (!old) assert.equal((await post(app.url, last)).inserted, 0)
        for (const width of [1, 4]) for (const write of [false, true]) {
          const samples: number[] = []
          for (let n = 0; n < 32; n += width) await Promise.all(Array.from({ length: width }, async () => {
            const start = performance.now()
            const result = write ? await app.request('/tasks/7/board', { kind: 'note', text: '核对记录', requestId: crypto.randomUUID() })
              : await app.request('/tasks')
            samples.push(performance.now() - start)
            if (write) assert.ok(result.id > 0)
            else assert.equal(result[0].id, 7)
          }))
          const key = `${old ? 'old' : 'current'}-${write ? 'write' : 'list'}-${width}`
          if (!general.has(key)) general.set(key, [])
          if (round >= 0) general.get(key)!.push(p(samples))
        }
      } finally { await app.close() }
    }
  }
  const delta = p(startup.current,.5) - p(startup.old,.5)
  console.log({ startup, delta, general: Object.fromEntries(Array.from(general, ([key, values]) => [key, p(values,.5)])) })
  assert.ok(delta <= 200)
  const app = await boot(false)
  try {
    const p95s = new Map([[1, [] as number[]], [4, [] as number[]]])
    for (let round = -3; round < 7; round++) for (const [width, samples] of p95s) {
      const tx: number[] = [], http: number[] = []
      let rss = 0
      for (let i = 0; i < 32; i += width) await Promise.all(Array.from({ length: width }, async () => {
        const body = packet()
        const start = performance.now()
        const result = await post(app.url, body)
        http.push(performance.now() - start)
        assert.equal(result.inserted, 100)
        assert.ok(result.ms > 0)
        tx.push(result.ms)
        rss = Math.max(rss, result.rss)
      }))
      if (round >= 0) {
        samples.push(p(tx))
        console.log({ width, round, p50: p(tx,.5), p95: p(tx), http95: p(http), rss })
      }
    }
    assert.equal(productionRows(dir).outcome_receipts, watermark * 100)
    for (const [width, samples] of p95s) {
      console.log({ width, median: p(samples,.5), range: [Math.min(...samples), Math.max(...samples)] })
      assert.ok(p(samples,.5) <= 25)
    }
  } finally { await app.close() }
})
