const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { inflateSync } = require('node:zlib')
const { PNG } = require('playwright-core/lib/utilsBundle')

const width = Number(process.argv[2])
const height = 844
const image = readFileSync(0)
assert(width === 390 || width === 1360)
assert.equal(image.readUInt32BE(8), 13)
assert.equal(image.toString('latin1', 12, 16), 'IHDR')
assert.equal(image.readUInt32BE(16), width)
assert.equal(image.readUInt32BE(20), height)
assert.deepEqual(image.subarray(24, 29), Buffer.from([8, 2, 0, 0, 0]))

// PNG.sync.read accepts a missing IDAT or a truncated zlib trailer.
const chunks = []
const end = image.length - 12
for (let offset = 33; offset < end;) {
  const size = image.readUInt32BE(offset)
  assert.equal(image.toString('latin1', offset + 4, offset + 8), 'IDAT')
  assert(offset + size + 12 <= end && chunks.length < 1024)
  chunks.push(image.subarray(offset + 8, offset + 8 + size))
  offset += size + 12
}
assert.equal(image.readUInt32BE(end), 0)
assert.equal(image.toString('latin1', end + 4, end + 8), 'IEND')
const stream = Buffer.concat(chunks)
const rasterSize = (1 + 3 * width) * height
const { buffer, engine } = inflateSync(stream, { info: true, maxOutputLength: rasterSize })
assert.equal(engine.bytesWritten, stream.length)
assert.equal(buffer.length, rasterSize)

const decoded = PNG.sync.read(image, { checkCRC: true })
assert.equal(decoded.data.length, width * height * 4)
