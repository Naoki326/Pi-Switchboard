import { isUtf8 } from 'node:buffer'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, link, mkdir, open, realpath, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { crc32, inflate } from 'node:zlib'
import type { Workspace } from '../development.ts'
import type { Revision } from '../model.ts'
import { imageType } from '../report-image.ts'
import { historyPath } from '../versions.ts'
import type { Asset } from './contract.ts'

const exec = promisify(execFile)
const decompress = promisify(inflate)
const MiB = 1024 * 1024

async function checkPng(data: Buffer) {
  const width = data.readUInt32BE(16), height = data.readUInt32BE(20)
  const channels = [1, 0, 3, 1, 2, 0, 4][data[25]]
  const depth = data[24]
  if (!width || !height || width * height > 16_000_000 || !channels ||
      !(depth === 8 || depth === 16 && data[25] !== 3 || channels === 1 && [1, 2, 4].includes(depth)) ||
      data.readUIntBE(26, 3) !== 0) throw Error('请使用不超过 1600 万像素的非交错静态 PNG')
  const chunks: Buffer[] = []
  let offset = 8
  let palette = 0
  let ended = false
  let transparency = false
  const color = data[25]
  for (let count = 0; offset < data.length && count < 16384; count++) {
    const length = data.readUInt32BE(offset)
    const type = data.toString('latin1', offset + 4, offset + 8)
    const end = offset + 8 + length
    if (crc32(data.subarray(offset + 4, end)) !== data.readUInt32BE(end) ||
        (offset === 8 ? type !== 'IHDR' || length !== 13 : type === 'IHDR') ||
        ['acTL', 'fcTL', 'fdAT', 'iCCP', 'zTXt', 'iTXt'].includes(type)) throw Error('PNG 数据无效或含动画、压缩元数据')
    if (!/^[a-zA-Z]{2}[A-Z][a-zA-Z]$/.test(type) ||
        (/^[A-Z]/.test(type) && !['IHDR', 'PLTE', 'IDAT', 'IEND'].includes(type))) throw Error('PNG 块类型无效')
    if (type === 'PLTE') {
      if (chunks.length || transparency || palette || color === 0 || color === 4 || !length || length % 3 ||
          length > 768 || (color === 3 && length / 3 > 2 ** depth)) throw Error('PNG 调色板无效')
      palette = length / 3
    }
    if (type === 'tRNS') {
      if (transparency || chunks.length || !length || (color === 3 ? length > palette :
          color === 0 ? length !== 2 : color !== 2 || length !== 6)) throw Error('PNG 透明度数据无效')
      transparency = true
    }
    if (type === 'IDAT') {
      if (ended || (color === 3 && !palette)) throw Error('PNG 缺少调色板或图像数据不连续')
      chunks.push(data.subarray(offset + 8, end))
    } else if (chunks.length) ended = true
    if (type === 'IEND' && (length || end + 4 !== data.length || !chunks.length)) throw Error('PNG 结尾损坏')
    offset = end + 4
    if (type === 'IEND' && !length && offset === data.length) {
      const stride = 1 + Math.ceil(width * depth * channels / 8)
      const size = stride * height
      const raw = await decompress(Buffer.concat(chunks), { maxOutputLength: size })
      if (raw.length !== size) throw Error('PNG 尺寸与内容不符')
      for (let row = 0; row < size; row += stride) if (raw[row] > 4) throw Error('PNG 行数据损坏')
      return
    }
  }
  throw Error('PNG 缺少结尾')
}

async function checkType(data: Buffer, type: string) {
  const image = imageType(data)
  if (type === 'image/png' && image === type) return checkPng(data)
  if (type === 'application/octet-stream') return
  if (!image && isUtf8(data) && !data.includes(0)) {
    if (type.startsWith('text/')) return
    if (type === 'application/json') { JSON.parse(data.toString()); return }
  }
  throw Error('内容与类型不符或不支持，请使用静态 PNG、UTF-8 文本、JSON 或二进制附件')
}

async function scope(dir: string, taskId: number, create: boolean) {
  if (!Number.isSafeInteger(taskId) || taskId < 1) throw Error('资源所属工作无效')
  let path = await realpath(dir)
  for (const part of ['artifacts', String(taskId)]) {
    path = join(path, part)
    if (create) await mkdir(path, { recursive: true, mode: 0o700 })
    if (await realpath(path) !== path) throw Error('资源目录不能是链接')
  }
  return path
}

function checkIdentity(asset: Asset) {
  if (typeof asset.digest !== 'string' || !/^[a-f0-9]{64}$/.test(asset.digest) ||
      !Number.isSafeInteger(asset.byteLength) || asset.byteLength < 0 || asset.byteLength > 32 * MiB) {
    throw Error(`资源 ${asset.id} 需要 SHA-256 和正确长度，单件限 32 MiB，请拆分`)
  }
}

async function openObject(path: string, asset: Asset) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size !== asset.byteLength) throw Error('资源长度不符')
    return file
  } catch (error) {
    await file.close()
    throw error
  }
}

export async function* assetChunks(dir: string, taskId: number, asset: Asset, signal?: AbortSignal): AsyncGenerator<Buffer> {
  checkIdentity(asset)
  const file = await openObject(join(await scope(dir, taskId, false), asset.digest), asset)
  try { yield* file.createReadStream({ signal }) } finally { await file.close() }
}

function checkDigest(data: Buffer, asset: Asset) {
  if (data.length !== asset.byteLength || createHash('sha256').update(data).digest('hex') !== asset.digest) {
    throw Error('资源散列不符')
  }
}

export async function validateAssetBytes(data: Buffer, asset: Asset) {
  checkDigest(data, asset)
  await checkType(data, asset.mediaType)
}

async function verified(path: string, asset: Asset) {
  const file = await openObject(path, asset)
  try {
    const data = await file.readFile()
    checkDigest(data, asset)
    return data
  } finally { await file.close() }
}

export async function readAsset(dir: string, taskId: number, asset: Asset): Promise<Buffer> {
  checkIdentity(asset)
  try {
    return await verified(join(await scope(dir, taskId, false), asset.digest), asset)
  } catch (cause) { throw Error(`资源 ${asset.id} 缺失或损坏`, { cause }) }
}

async function publish(folder: string, asset: Asset, data: Buffer) {
  const target = join(folder, asset.digest)
  const existing = await verified(target, asset).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (existing) {
    if (!existing.equals(data)) throw Error('副本与已封存内容不符')
    return checkType(existing, asset.mediaType)
  }
  const temp = join(folder, '.' + randomUUID())
  try {
    await writeFile(temp, data, { flag: 'wx', mode: 0o400, flush: true })
    const stored = await verified(temp, asset)
    await checkType(stored, asset.mediaType)
    // link publishes the complete object only if nobody else won the race.
    try { await link(temp, target) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      await verified(target, asset)
    }
  } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error }) }
}

export function assetFiles(assets: Asset[], paths: Record<string, string>) {
  if (!paths || typeof paths !== 'object' || Array.isArray(paths) || Object.keys(paths).length !== assets.length ||
      new Set(assets.map(a => a.id)).size !== assets.length) {
    throw Error('请为每份资源指定一个副本内文件')
  }
  let total = 0
  return assets.map(asset => {
    checkIdentity(asset)
    total += asset.byteLength
    if (total > 256 * MiB) throw Error('资源合计限 256 MiB，请拆分交付')
    const path = paths[asset.id]
    if (!Object.hasOwn(paths, asset.id) || typeof path !== 'string' || /[:\\\0-\x1f]/.test(path) ||
        path.split('/').some(part => !part || part === '.' || part === '..')) throw Error(`资源 ${asset.id} 需要副本内相对路径`)
    return { asset, path }
  })
}

export type AssetSource = Pick<Workspace, 'snapshot'> | Pick<Revision, 'root' | 'tree'>

export async function collectAssets(dir: string, taskId: number, source: AssetSource | undefined,
  assets: Asset[], paths: Record<string, string>): Promise<void> {
  const selected = assetFiles(assets, paths)
  if (!selected.length) return
  if (!source) throw Error('没有工作副本，请只交内联正文')
  // A read-only inspection already has an immutable input. Never stage its checkout.
  const { root, tree } = 'snapshot' in source ? await source.snapshot() : source
  if (!/^[0-9a-f]{40}$/.test(tree)) throw Error('工作副本快照无效')
  const cwd = await historyPath(dir, root)
  const git = async (limit: number, ...args: string[]) => (await exec('git', [
    '--git-dir=.', '--work-tree=.', '--literal-pathspecs', ...args,
  ], { cwd, encoding: 'buffer', maxBuffer: limit, timeout: 30000, windowsHide: true,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '', GIT_NO_REPLACE_OBJECTS: '1' } })).stdout
  const folder = await scope(dir, taskId, true)
  for (const { asset, path } of selected) {
    const entry = (await git(8192, 'ls-tree', '-lz', tree, '--', path)).toString()
    const match = /^100(?:644|755) blob ([0-9a-f]{40}) +(\d+)\t/.exec(entry)
    if (!match || entry.slice(match[0].length) !== path + '\0' || Number(match[2]) !== asset.byteLength) {
      throw Error(`资源 ${asset.id} 缺失、不是普通文件或长度不符`)
    }
    const data = await git(Math.max(1, asset.byteLength), 'cat-file', 'blob', match[1])
    try { await publish(folder, asset, data) } catch (cause) {
      throw Error(`资源 ${asset.id} 封存失败，请核对散列、类型和尺寸`, { cause })
    }
  }
}
