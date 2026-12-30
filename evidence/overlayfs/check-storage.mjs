import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Recompute from the volume counters; allocated blocks are an independent
// attribution check, not a substitute for the volume measurement.
export function check({ environment, assetBytes, assetSha, gzipBytes, concurrency, preparation, full, overlay }) {
  assert.ok(gzipBytes >= assetBytes, 'fixture compressed unexpectedly')
  assert.ok(concurrency > 1)
  assert.equal(preparation.before.historyBytes, 0)
  assert.ok(preparation.seed.tempBytes >= assetBytes)
  assert.equal(preparation.ready.tempBytes, 0)
  assert.ok(preparation.ready.historyBytes > 0)
  for (const group of [full, overlay]) {
    for (const views of [group.views, group.afterWrites]) {
      assert.equal(views.length, concurrency)
      for (const view of views) {
        assert.equal(view.type === 'overlayfs', group === overlay)
        assert.equal(view.asset, assetSha)
      }
    }
    const { before, one, many, edited, closed } = group
    for (const stage of [before, one, many, edited, closed]) {
      assert.equal(stage.available, stage.bavail * environment.blockBytes)
      assert.equal(stage.historyBytes, preparation.ready.historyBytes)
    }
    assert.equal(before.tempBytes, 0)
    assert.equal(closed.tempBytes, 0)
    for (const stage of [one, many, edited]) {
      const copies = group === full && stage !== one ? concurrency : 1
      assert.equal(stage.assets.length, copies, 'unexpected physical asset count')
      assert.equal(new Set(stage.assets.map(a => a.ino)).size, copies)
      for (const a of stage.assets) {
        assert.equal(a.links, 1)
        assert.ok(a.blocks * 512 >= assetBytes)
      }
      assert.ok(stage.tempBytes >= copies * assetBytes)
    }
  }
  const pages = views => views.map(v => v.page)
  assert.deepEqual(pages(full.views), pages(overlay.views))
  assert.deepEqual(pages(full.afterWrites), pages(overlay.afterWrites))
  assert.equal(new Set(pages(full.views)).size, 1)
  assert.equal(new Set(pages([...full.views, ...full.afterWrites])).size, concurrency + 1)
  const extra = (concurrency - 1) * assetBytes
  assert.ok(full.one.available - full.many.available >= extra, 'full copies not visible on volume')
  assert.ok(overlay.one.available - overlay.many.available < extra, 'volume grew by full copies')
  assert.ok(overlay.before.available - overlay.edited.available < full.before.available - full.edited.available,
    'no volume savings after edits')
  assert.ok(overlay.edited.tempBytes < full.edited.tempBytes, 'no attributable savings after edits')
}

if (import.meta.main) check(JSON.parse(readFileSync(process.argv[2], 'utf8')))
