import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpus, loadavg } from 'node:os'
import { collectAssets, readAsset } from '../src/artifacts/assets.ts'
import { hallWorkspace, inventory } from './artifact-assets.integration.ts'
import { hallCommit } from './artifact-hall.ts'

const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000 }).trim()
const hall = await hallWorkspace()
const { dir, files, workspace } = hall
const images = hall.assets.filter(a => a.mediaType === 'image/png')
const paths = Object.fromEntries(images.map(a => [a.id, hall.paths[a.id]]))
const bytes = images.reduce((sum, a) => sum + a.byteLength, 0)
const report = (value: object) => console.log(JSON.stringify(value))
report({ revision, hallCommit, cpu: cpus()[0].model, cores: cpus().length, node: process.version, load: loadavg(), bytes, refs: images.length })
let failures = 0
try {
  assert.equal(images.length, 10)
  for (let round = 0; round < 5; round++) {
    const cold: number[] = [], warm: number[] = []
    try {
      for (let i = 0; i < 20; i++) {
        const taskId = 1 + round * 20 + i
        let first
        for (const samples of [cold, warm]) {
          const start = performance.now()
          await collectAssets(dir, taskId, workspace, images, paths)
          samples.push(performance.now() - start)
          const objects = await inventory(dir, taskId)
          assert.equal(objects.length, 10)
          assert.equal(objects.reduce((sum, o) => sum + o.size, 0), bytes)
          if (first) assert.deepEqual(objects, first)
          first = objects
          for (const a of images) assert.deepEqual(await readAsset(dir, taskId, a), files.get(paths[a.id]))
        }
      }
    } catch (error) { failures++; throw error } finally {
      const p95 = (samples: number[]) => samples.toSorted((a, b) => a - b)[18]
      report({ round, cold, warm, coldP95: p95(cold), warmP95: p95(warm), load: loadavg(), failures })
    }
  }
} finally { await hall.close() }
