import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { crc32 } from 'node:zlib'
import { sha } from './artifact-baseline.ts'
import { codeId, png, seed } from './artifact-fixture.ts'
import { launch } from './fixture.ts'
import { parseArtifact } from '../src/artifacts/contract.ts'

function largeImage() {
  const pixel = Buffer.from(png.split(',')[1], 'base64')
  const pad = Buffer.alloc(32 * 2 ** 20 - pixel.length, 32)
  pad.writeUInt32BE(pad.length - 12)
  pad.write('tEXtCaption\0', 4)
  pad.writeUInt32BE(crc32(pad.subarray(4, -4)), pad.length - 4)
  return Buffer.concat([pixel.subarray(0, -12), pad, pixel.subarray(-12)])
}

test('满额导出：两条连接完整读取，第三条途中取消，不影响正文和原件', { timeout: 110000 }, async t => {
  const app = await launch(undefined, { preload: new URL('./artifact-export-rss.mjs', import.meta.url) })
  t.after(app.close)
  await seed(app)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  const image = largeImage()
  const digest = sha(image)
  const folder = join(app.dir, 'artifacts', '1')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, digest), image)
  const assets = Array.from({ length: 8 }, (_, i) => ({ id: 'file' + i, caption: '压力件' + i,
    mediaType: 'image/png', byteLength: image.length, digest, relation: 'work' }))
  const manifest = JSON.stringify(parseArtifact({ formatVersion: 1, title: '并发导出', assets,
    sections: [{ id: 'main', title: '对照', blocks: assets.map((a, i) =>
      ({ kind: 'media', id: 'picture' + i, name: a.caption, assetId: a.id })) }] }))
  db.prepare(`INSERT INTO artifacts SELECT id,taskId,cycle,executor,NULL,revision,?,? FROM runs WHERE id=?`)
    .run(manifest, sha(manifest), codeId)
  for (const asset of assets) db.prepare('INSERT INTO artifact_assets VALUES(?,?,?)').run(codeId, asset.id, digest)

  const url = app.url + '/api/runs/' + codeId + '/artifact'
  const signal = AbortSignal.timeout(95000)
  const start = performance.now()
  const [a, b, cancel] = await Promise.all([1, 2, 3].map(async () => {
    const response = await fetch(url + '/export', { signal })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('transfer-encoding'), 'chunked')
    return response.body!.getReader()
  }))
  const headers = performance.now() - start
  assert.ok((await cancel.read()).value?.byteLength)
  await cancel.cancel()
  const read = async (reader: typeof a) => {
    const hash = createHash('sha256')
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      hash.update(value)
      size += value.byteLength
    }
    return { size, hash: hash.digest('hex') }
  }
  const [left, right, body] = await Promise.all([read(a), read(b), fetch(url, { signal }).then(r => r.json())])
  assert.equal(body.digest, sha(manifest))
  assert.deepEqual(left, right)
  assert.ok(left.size > 2 * 8 * image.length * 4 / 3)
  assert.equal(sha(readFileSync(join(folder, digest))), digest)
  const closed = readFileSync(join(app.dir, 'export-rss.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.deepEqual(closed.map(c => c.complete).sort(), [false, true, true])
  t.diagnostic(JSON.stringify({ ...left, headers, elapsed: performance.now() - start, closed }))
})
