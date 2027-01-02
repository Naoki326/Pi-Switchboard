import assert from 'node:assert/strict'
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildMediaFixtureBundle,
  findAssetUsages,
  resolveFrameInputs,
  sha256File,
} from './media-edit-fixture.ts'

test('无声初剪与重剪第 15 帧分别对应出发+行走和到位+行走，并可从工程重渲染与双向查证', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sb122-media-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { assets, r1, r2, r3 } = buildMediaFixtureBundle(dir)

  assert.equal(r1.audioStreams, 0)
  assert.equal(r2.audioStreams, 0)
  assert.equal(r3.audioStreams, 0)
  assert.equal(r1.frameCount, 30)
  assert.equal(r2.frameCount, 30)
  assert.equal(r3.frameCount, 20)

  assert.equal(assets.depart.sha256, assets.lookalike.sha256)
  assert.notEqual(assets.depart.sha256, assets.arrive.sha256)
  assert.notEqual(assets.depart.sha256, assets.walk.sha256)

  const f15R1 = resolveFrameInputs(dir, r1, 15)
  const f15R2 = resolveFrameInputs(dir, r2, 15)
  assert.equal(f15R1.status, 'verified')
  assert.equal(f15R2.status, 'verified')
  assert.deepEqual(f15R1.inputs.map(i => ({ assetId: i.assetId, label: i.label, sha256: i.sha256, availability: i.availability })), [
    { assetId: 'depart', label: '出发', sha256: assets.depart.sha256, availability: 'available' },
    { assetId: 'walk', label: '行走', sha256: assets.walk.sha256, availability: 'available' },
  ])
  assert.deepEqual(f15R2.inputs.map(i => ({ assetId: i.assetId, label: i.label, sha256: i.sha256, availability: i.availability })), [
    { assetId: 'arrive', label: '到位', sha256: assets.arrive.sha256, availability: 'available' },
    { assetId: 'walk', label: '行走', sha256: assets.walk.sha256, availability: 'available' },
  ])

  for (const [rev, leadId] of [[r1, 'depart'], [r2, 'arrive']] as const) {
    const first = rev.decodedFrameSha256[0], last = rev.decodedFrameSha256.at(-1)!
    for (let f = 1; f <= 30; f++) {
      const h = rev.decodedFrameSha256[f - 1]
      if (f <= 11) {
        assert.equal(h, first)
        assert.deepEqual(rev.frameMap[f].map(i => i.assetId), [leadId])
      } else if (f <= 20) {
        assert.notEqual(h, first)
        assert.notEqual(h, last)
        assert.deepEqual(rev.frameMap[f].map(i => i.assetId), [leadId, 'walk'])
      } else {
        assert.equal(h, last)
        assert.deepEqual(rev.frameMap[f].map(i => i.assetId), ['walk'])
      }
    }
  }
  assert.notEqual(f15R1.decodedSha256, f15R2.decodedSha256)
  assert.equal(r1.decodedFrameSha256[25], r2.decodedFrameSha256[25])

  assert.deepEqual(findAssetUsages([r1, r2], 'depart', assets.depart.sha256), [
    { revision: 'R1', firstFrame: 1, lastFrame: 20, frameCount: 20 },
  ])
  assert.deepEqual(findAssetUsages([r1, r2], 'arrive', assets.arrive.sha256), [
    { revision: 'R2', firstFrame: 1, lastFrame: 20, frameCount: 20 },
  ])
  assert.deepEqual(findAssetUsages([r1, r2], 'walk', assets.walk.sha256), [
    { revision: 'R1', firstFrame: 12, lastFrame: 30, frameCount: 19 },
    { revision: 'R2', firstFrame: 12, lastFrame: 30, frameCount: 19 },
  ])
  assert.deepEqual(findAssetUsages([r1, r2], 'depart-lookalike', assets.lookalike.sha256), [])

  assert.equal(r3.parentRevision, 'R2')
  assert.notEqual(r3.outputSha256, r2.outputSha256)
  assert.equal(sha256File(join(dir, r1.outputPath)), r1.outputSha256)
  assert.equal(sha256File(join(dir, r2.outputPath)), r2.outputSha256)
})

test('缺映射归未知，移走原件或改坏摘要显式报缺口而不误认相似图或新版', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sb122-gaps-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { assets, r1 } = buildMediaFixtureBundle(dir)

  assert.deepEqual(resolveFrameInputs(dir, null, 15), { status: 'unknown', frame: 15, inputs: [] })

  const departPath = join(dir, assets.depart.path)
  const movedPath = join(dir, 'moved-depart.png')
  renameSync(departPath, movedPath)
  const missingSource = resolveFrameInputs(dir, r1, 15)
  assert.equal(missingSource.status, 'verified')
  assert.deepEqual(missingSource.inputs.map(i => [i.assetId, i.availability]), [
    ['depart', 'missing'],
    ['walk', 'available'],
  ])

  writeFileSync(departPath, 'tampered-bytes')
  const tamperedSource = resolveFrameInputs(dir, r1, 15)
  assert.equal(tamperedSource.status, 'verified')
  assert.deepEqual(tamperedSource.inputs.map(i => [i.assetId, i.availability]), [
    ['depart', 'digest_mismatch'],
    ['walk', 'available'],
  ])

  writeFileSync(join(dir, r1.outputPath), 'corrupted-video')
  assert.equal(resolveFrameInputs(dir, r1, 15).status, 'output_digest_mismatch')
})
