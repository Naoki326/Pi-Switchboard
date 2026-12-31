import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

type Round = { width: number; cold: boolean; side: number; round: number; failures: number; samples: Record<string,number>[] }
const rows: Round[] = readFileSync(process.argv[2], 'utf8').trim().split('\n').map(line => JSON.parse(line))
const percentile = (values: number[], p: number) => values.sort((a,b) => a-b)[Math.ceil(values.length * p) - 1]
for (const width of [1440,390,320,1360]) for (const cold of [true,false]) {
  const group = rows.filter(r => r.width === width && r.cold === cold)
  assert.equal(group.length, 10, '缺少完整轮次 ' + width)
  for (const [i,row] of group.entries()) {
    assert.equal(row.round, Math.floor(i / 2))
    assert.equal(row.side, i % 2)
    assert.equal(row.failures, 0)
    assert.equal(row.samples.length, 20)
  }
  for (const metric of ['total','fetch','render','back']) {
    const pair = [0,1].map(side => {
      const runs = group.filter(r => r.side === side).map(r => percentile(r.samples.map(s => s[metric]), .95))
      const median = percentile([...runs], .5)
      return { runs: runs.map(n => n.toFixed(1)).join(', '), median, low: Math.min(...runs), high: Math.max(...runs) }
    })
    const format = (r: typeof pair[number]) => r.median.toFixed(1) + ' [' + r.low.toFixed(1) + ', ' + r.high.toFixed(1) + ']'
    console.log('|', width, cold ? '冷' : '热', '|', metric, '|', ...pair.map(r => format(r) + ' |'), pair.map(r => r.runs).join(' / '), '|')
  }
}
