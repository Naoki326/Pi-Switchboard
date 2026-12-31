import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { cpus, loadavg } from 'node:os'
import { gzipSync } from 'node:zlib'
import { seed } from '../../../../test/artifact-fixture.ts'
import { samples, sha } from '../../../../test/artifact-baseline.ts'

const rows = samples()
const browser = await chromium.launch({ executablePath: process.env.CHROME })
const apps = []
const log = { node: process.version, chrome: browser.version(), cores: cpus().length, cpu: cpus()[0].model,
  samples: rows.map(r => sha(r.output)), builds: {}, rounds: [], failures: 0 }
const sections = Array.from({ length: 1000 }, (_, i) => ({ id: 's' + i, title: '分段'.repeat(20) + i,
  blocks: [{ id: 'body', kind: 'text', text: 'x'.repeat(1050) }] }))
const manifest = JSON.stringify({ formatVersion: 1, title: '压力', sections, assets: [] })
const save = () => writeFileSync('.scratch/b3.json', JSON.stringify(log))
try {
  for (const [side, root] of [['AR01', '.scratch/ar01'], ['base', '.scratch/base'], ['head', '.']]) {
    const { launch } = await import(pathToFileURL(resolve(root, 'test/fixture.ts')))
    const app = await launch(undefined, { preload: new URL('./http.mjs', import.meta.url) })
    const entry = { app, side }
    apps.push(entry)
    const js = readFileSync(join(root, 'dist/app.js'))
    log.builds[side] = [sha(js), gzipSync(js).length]
    await seed(app)
    for (let i = 3; i <= 8; i++) await app.request('/tasks', { goal: '样本' + i })
    const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
    for (const r of rows) db.prepare(`INSERT INTO runs(id,requestId,taskId,cycle,executor,agentId,startedAt,endedAt,status,output)
      SELECT ?,?,?,?,executor,agentId,startedAt,endedAt,status,? FROM runs WHERE id='report'`).run(r.id,r.id,r.taskId,r.cycle,r.output)
    if (side === 'head') db.prepare(`INSERT INTO artifacts SELECT id,taskId,cycle,executor,NULL,revision,?,? FROM runs WHERE id='team'`).run(manifest, sha(manifest))
    db.close()
    entry.page = await browser.newPage()
    await entry.page.goto(app.url + '/favicon.svg')
    entry.routes = { desk: '/desk', report: `/runs/${rows[0].id}/report` }
    if (side === 'head') Object.assign(entry.routes, { T: `/runs/${rows[0].id}/artifact`, N0: `/runs/${rows[1].id}/artifact`,
      stress: '/runs/team/artifact', body: '/runs/team/artifact/sections/s999' })
  }
  for (const mode of ['cold', 'warm']) for (let round = 0; round < 5; round++) {
    for (const { side, app, page, routes } of apps) {
      const data = { mode, round, side, load: loadavg(), probes: {} }
      for (const [name, path] of Object.entries(routes)) {
        const prefix = `${mode}-${round}-${name}-`
        const client = await page.evaluate(async ({ path, prefix, digest, stress }) => {
          const points = []
          for (let n = -1; n < 20; n++) {
            const url = '/api' + path + '?probe=' + prefix + n
            const start = performance.now()
            const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(5000) })
            const text = await res.text()
            const value = JSON.parse(text)
            const ms = performance.now() - start
            const bytes = new TextEncoder().encode(text).length
            if (!res.ok) throw Error('status ' + res.status)
            if (path === '/desk') {
              if (value.tasks.length !== 8 || text.includes('分段分段')) throw Error('desk')
            } else if (path.endsWith('/report')) {
              const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value.output))
              if (new Uint8Array(hash).toHex() !== digest) throw Error('report')
            } else if (path.endsWith('/artifact')) {
              if (bytes > 131072 || value.digest !== digest || value.runId !== path.split('/')[2] || !value.sections.length ||
                value.sections.some(s => s.blocks) || (stress && !value.nextOffset)) throw Error('index')
            } else if (value.id !== 's999' || value.blocks[0].text !== 'x'.repeat(1050)) throw Error('body')
            if (n >= 0) points.push([+ms.toFixed(3), bytes])
          }
          return points
        }, { path, prefix, digest: name === 'stress' ? sha(manifest) : log.samples[name === 'N0' ? 1 : 0], stress: name === 'stress' })
        const server = readFileSync(join(app.dir, 'http.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(r => r[0].startsWith(prefix))
        assert.equal(server.length, 21)
        const connections = new Set(server.map(r => r[4])).size
        if (mode === 'cold') assert.equal(connections, 21)
        data.probes[name] = { connections, points: client.map(([ms, bytes], i) => {
          const [key, status, length, serverMs] = server[i+1]
          assert.deepEqual([key, status, Number(length)], [prefix+i, 200, bytes])
          return [ms, bytes, serverMs]
        }) }
      }
      log.rounds.push(data)
      console.log(mode, round, side)
      save()
    }
  }
} catch (error) { log.failures++; save(); throw error }
finally { await browser.close(); await Promise.all(apps.map(({ app }) => app.close())) }
