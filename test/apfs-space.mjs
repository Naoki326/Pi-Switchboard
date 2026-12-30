// Opt-in Mac hardware test (#70). See docs/evidence/macos-apfs-70 for the isolated launch.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { measure } from './measure-apfs.mjs'

const replay = process.argv[2]
const report = replay ? JSON.parse(await readFile(replay, 'utf8')) : await measure()
if (!replay) await writeFile(join(tmpdir(), 'raw.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
for (const { usedKiB, raw } of report.samples) {
  const readings = raw.map(line => Number(line.split(/\s+/)[2])).sort((a, b) => a - b)
  assert.equal(readings.length, 5)
  assert.equal(readings[2], usedKiB)
}
assert.deepEqual(report.clone, report.full)
assert.equal(report.clone.length, 4)
const used = stage => report.samples.find(s => s.stage === stage).usedKiB
const delta = (to, from) => used(to) - used(from)
const staticKiB = 384 * 1024
assert.ok(delta('cloneMany', 'cloneOne') < staticKiB, 'additional clones duplicated a static payload')
assert.ok(delta('fullMany', 'fullOne') > 2 * staticKiB, 'three additional independent copies did not allocate their payloads')
for (const group of ['clone', 'full']) {
  const total = delta(group + 'Edited', group + 'Before') + delta('prepared', 'source')
  console.log(group, 'KiB including temporary baseline and history:', total)
}
assert.ok(delta('cloneEdited', 'cloneBefore') < delta('fullEdited', 'fullBefore'))
assert.ok(report.cloneIds && report.fullIds, 'no kernel clone IDs for the two groups')
for (const file of Object.keys(report.sizesMiB)) {
  const ids = group => report[group].map(row => row[file])
  assert.equal(ids('cloneIds').length, 4)
  assert.equal(new Set(ids('cloneIds')).size, 1, file)
  assert.equal(new Set([report.sourceIds[file], ...ids('cloneIds'), ...ids('fullIds')]).size, 6, file)
}
