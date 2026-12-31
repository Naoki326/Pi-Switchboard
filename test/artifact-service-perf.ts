import { readFileSync, appendFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadavg } from 'node:os'
import assert from 'node:assert/strict'
import type { launch } from './fixture.ts'
import type { baseline } from './artifact-baseline.ts'

const first = process.argv[2] ?? '.'
const path = '.scratch/service-' + Date.now() + '.jsonl'
mkdirSync('.scratch', { recursive: true })
console.log(path)
for (const cold of [true,false]) for (let round = 0; round < 5; round++) {
  for (const [side, root] of [first, '.'].entries()) {
    const target = (file: string) => pathToFileURL(resolve(root, 'test', file)).href
    const fixture: typeof import('./fixture.ts') = await import(target('fixture.ts'))
    const app: Awaited<ReturnType<typeof launch>> = await fixture.launch(undefined, {
      preload: new URL('./artifact-transaction.ts', import.meta.url),
    })
    const timings = []
    try {
      const { id: agentId } = await app.request('/agents', { name: '北辰', role: '调研', provider: 'lab', model: 'scout' })
      for (let n = 0; n < 20; n++) {
        const goal = '比较协作框架 ' + n
        const { id } = await app.request('/tasks', { goal })
        const result = await app.request('/tasks/' + id + '/runs', { agentId, requestId: crypto.randomUUID() })
        const run = await fixture.waitRun(app, result.id, r => r.status === 'succeeded')
        assert.ok(run.output.includes(goal))
        const last = JSON.parse(readFileSync(join(app.dir,'timing.jsonl'), 'utf8').trim().split('\n').at(-1)!)
        assert.equal(last.id, result.id)
        timings.push([last.lock, last.held, last.total])
      }
    } finally { await app.close() }
    const open: typeof baseline = (await import(target('artifact-baseline.ts'))).baseline
    const source = await open()
    const requests = []
    try {
      for (const route of ['/desk', '/runs/' + source.rows[0].id + '/report']) {
        for (let n = 0; n < 20; n++) {
          const start = performance.now()
          const res = await fetch(source.url + '/api' + route, { headers: cold ? { Connection: 'close' } : {}, signal: AbortSignal.timeout(5000) })
          const data = await res.text()
          const value = JSON.parse(data)
          const ms = performance.now() - start
          assert.equal(res.status, 200)
          if (route === '/desk') assert.equal(value.tasks.length, 8)
          else assert.equal(value.output, source.rows[0].output)
          requests.push([route === '/desk' ? 'desk' : 'report', ms, Buffer.byteLength(data)])
        }
      }
    } finally { await source.close() }
    appendFileSync(path, JSON.stringify({ coldConnection: cold, round, side, load: loadavg(), real: source.real, timings, requests }) + '\n')
  }
}
