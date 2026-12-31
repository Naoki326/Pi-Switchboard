import {readFileSync, writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {join} from 'node:path'

const r=JSON.parse(readFileSync(join(process.argv[2],'report.json')))
assert(r.valid && !r.smoke && r.errors===0 && r.runs.length===20)
for (const build of r.builds) {
  assert.equal(build.changes,'')
  delete build.root
}
assert.deepEqual(r.builds[0].sample.slice(1),r.builds[1].sample.slice(1))
delete r.executablePath
const text=JSON.stringify(r,null,2)+'\n'
assert(!/\/Users\/|\/private\/|file:\/\/|\/var\/folders\//.test(text))
writeFileSync(join(import.meta.dirname,r.metal?'metal.json':'results.json'),text)
for(const s of r.summary){
  const fmt=k=>s[k].median.toFixed(1)
  console.log([s.device,s.phase,s.side,fmt('rafMedianMs'),fmt('rafP95Ms'),fmt('taskMsPerSec'),fmt('scriptMsPerSec'),fmt('heapMedianMiB'),s.heapPeakMiB.max.toFixed(1)].join(' | '))
}
