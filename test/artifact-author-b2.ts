import assert from 'node:assert/strict'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadavg } from 'node:os'
import { pathToFileURL } from 'node:url'
import { launch, waitRun } from './fixture.ts'

const main: typeof import('./fixture.ts') = await import(pathToFileURL(join(process.argv[2],'test','fixture.ts')).href)
const log = '.scratch/author-' + Date.now() + '.jsonl'
console.log(log)
for (let round = 0; round < 5; round++) for (const side of ['main','candidate']) {
  const app = await (side === 'main' ? main.launch : launch)()
  const counts = () => readFileSync(join(app.dir,'requests.jsonl'),'utf8').trim().split('\n').filter(Boolean).length
  try {
    const { id: agentId } = await app.request('/agents', { name: '编辑', role: '编审', provider: 'lab', model: 'scout' })
    const run = async (goal: string) => {
      const { id } = await app.request('/tasks',{ goal })
      const before = counts()
      const started = await app.request('/tasks/' + id + '/runs',{ agentId,requestId: crypto.randomUUID() })
      const complete = await waitRun(app, started.id, r => r.status === 'succeeded')
      return { id: complete.id, calls: counts() - before, output: complete.output }
    }
    const receipts: number[][] = []
    const plain: number[] = []
    for (let i = 0; i < 20; i++) {
      const item = await run('比较协作框架 ' + i)
      assert.equal(item.calls, 1)
      assert.ok(item.output.includes('比较协作框架'))
      plain.push(item.calls)
      if (side === 'main') continue
      const result = await run('分开交回稿件与说明')
      const report = await app.request('/runs/' + result.id + '/report')
      assert.equal(result.calls,5)
      assert.equal(report.output,'执行说明：已核对来源。')
      const section = await app.request('/runs/' + result.id + '/artifact/sections/opening')
      assert.equal(section.blocks[0].text,'黄昏，雨停了。')
      const times = report.events.filter((e: {tool:string;failed:number}) => e.tool === 'prepare_artifact' && !e.failed)
        .map((e: {endedAt:string;startedAt:string}) => Date.parse(e.endedAt) - Date.parse(e.startedAt))
      assert.equal(times.length,2)
      assert.ok(times.every(Number.isFinite))
      receipts.push(times)
    }
    appendFileSync(log,JSON.stringify({ round,side,plain,receipts,load:loadavg() }) + '\n')
  } finally { await app.close() }
}
