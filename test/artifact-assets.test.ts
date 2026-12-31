import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { collectAssets, readAsset } from '../src/artifacts/assets.ts'
import type { Asset } from '../src/artifacts/contract.ts'
import type { Workspace } from '../src/development.ts'
import { png } from './artifact-fixture.ts'

function asset(data: Buffer, mediaType = 'text/plain'): Asset {
  return { id: 'a', mediaType, byteLength: data.length, digest: createHash('sha256').update(data).digest('hex'), caption: '附件', relation: 'work' }
}

async function fixture(t: TestContext, data: Buffer) {
  const dir = await mkdtemp(join(tmpdir(), 'asset-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = randomUUID(), cwd = join(dir, 'development', root)
  await mkdir(cwd, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['--git-dir=.', '--work-tree=.', ...args], { cwd, timeout: 5000, encoding: 'utf8' }).trim()
  git('init', '-q')
  await writeFile(join(cwd, 'file'), data)
  await symlink('file', join(cwd, 'link'))
  await symlink('..', join(cwd, 'parent'))
  git('add', 'file', 'link', 'parent')
  const tree = git('write-tree')
  const snapshot: Workspace['snapshot'] = async () => ({ root, tree, base: tree, patch: '', files: [] })
  const workspace = { snapshot } as Workspace
  const collect = (a: Asset, path = 'file') => collectAssets(dir, 1, workspace, [a], { a: path })
  return { dir, workspace, collect, folder: join(dir, 'artifacts', '1') }
}

test('只取显式选择的普通文件，链接本身的字节也不能交付', async t => {
  const data = Buffer.from('file'), a = asset(data)
  const { collect, dir, workspace } = await fixture(t, data)
  await collectAssets(dir, 1, undefined, [], {})
  await assert.rejects(collectAssets(dir, 1, undefined, [a], { a: 'file' }))
  for (const path of ['link', 'parent/file', '../file', '/file', 'a\\file', ':file', './file', 'file\0', 'missing', '*']) {
    await assert.rejects(collect(a, path), path)
  }
  await assert.rejects(collect({ ...a, digest: '../file' }))
  await assert.rejects(collect({ ...a, byteLength: 32 * 2 ** 20 + 1 }), /32 MiB/)
  const large = Array.from({ length: 9 }, (_, i) => ({ ...a, byteLength: 32 * 2 ** 20, id: String(i) }))
  await assert.rejects(collectAssets(dir, 1, workspace, large, Object.fromEntries(large.map(x => [x.id, 'file']))), /256 MiB/)
  await assert.rejects(readAsset(dir, 1, a))
})

test('并发重放只保留一份，损坏或丢失不回填，拒绝对象链接', async t => {
  const data = Buffer.from('原稿'), a = asset(data)
  const { collect, dir, folder } = await fixture(t, data)
  await assert.rejects(collect({ ...a, digest: '0'.repeat(64) }))
  await Promise.all([collect(a), collect(a)])
  assert.deepEqual(await readdir(folder), [a.digest])
  assert.deepEqual(await readAsset(dir, 1, a), data)
  await assert.rejects(readAsset(dir, 2, a))
  const path = join(folder, a.digest)
  await chmod(path, 0o600)
  await writeFile(path, '改稿')
  await assert.rejects(readAsset(dir, 1, a))
  await assert.rejects(collect(a))
  await rm(path)
  await assert.rejects(readAsset(dir, 1, a))
  await writeFile(join(dir, 'other'), data)
  await symlink(join(dir, 'other'), path)
  await assert.rejects(readAsset(dir, 1, a))
  await assert.rejects(collect(a))
})

test('PNG 按尺寸限制解压，不接受伪装、超像素或有效校验码的过量压缩流', async t => {
  const pixel = Buffer.from(png.split(',')[1], 'base64')
  const huge = Buffer.from(pixel)
  huge.writeUInt32BE(16_000_001, 16)
  huge.writeUInt32BE(crc32(huge.subarray(12, 29)), 29)
  const compressed = deflateSync(Buffer.alloc(2 ** 20))
  const chunk = Buffer.concat([Buffer.alloc(4), Buffer.from('IDAT'), compressed, Buffer.alloc(4)])
  chunk.writeUInt32BE(compressed.length)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  const bomb = Buffer.concat([pixel.subarray(0, 33), chunk, pixel.subarray(-12)])
  for (const data of [Buffer.from('<html>'), huge, bomb, pixel.subarray(0, 30)]) {
    const { collect } = await fixture(t, data)
    await assert.rejects(collect(asset(data, 'image/png')))
  }
  const { collect } = await fixture(t, pixel)
  await assert.rejects(collect(asset(pixel, 'image/jpeg')))
  await collect(asset(pixel, 'image/png'))
})

test('索引色 PNG 要有调色板，不能重复、越界或晚于图像数据', async t => {
  function chunk(type: string, data: Buffer) {
    const buf = Buffer.concat([Buffer.alloc(4), Buffer.from(type), data, Buffer.alloc(4)])
    buf.writeUInt32BE(data.length)
    buf.writeUInt32BE(crc32(buf.subarray(4, -4)), buf.length - 4)
    return buf
  }
  const pixel = Buffer.from(png.split(',')[1], 'base64')
  const header = Buffer.concat([pixel.subarray(0, 8), chunk('IHDR', Buffer.from('00000001000000010103000000', 'hex'))])
  const palette = chunk('PLTE', Buffer.alloc(6))
  const data = chunk('IDAT', deflateSync(Buffer.from([0,0])))
  for (const parts of [[palette, data], [data], [palette, palette, data], [data, palette],
    [chunk('PLTE', Buffer.alloc(9)), data], [palette, chunk('ZOOM', Buffer.alloc(0)), data]]) {
    const file = Buffer.concat([header, ...parts, pixel.subarray(-12)])
    const { collect } = await fixture(t, file)
    const run = collect(asset(file, 'image/png'))
    if (parts[0] === palette && parts[1] === data) await run
    else await assert.rejects(run)
  }
})

test('WebP 只作为原始二进制附件，不冒充可预览图片', async t => {
  const data = Buffer.from('RIFF0000WEBP')
  const { collect, dir } = await fixture(t, data)
  await assert.rejects(collect(asset(data, 'image/webp')))
  const binary = asset(data, 'application/octet-stream')
  await collect(binary)
  assert.deepEqual(await readAsset(dir, 1, binary), data)
})
