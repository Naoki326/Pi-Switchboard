import { createHash } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { imageType, type reportImages } from '../report-image.ts'
import { assetChunks } from './assets.ts'
import type { Asset } from './contract.ts'
import { contentDigest, type Snapshot } from './store.ts'

const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;')

const relations = { work: '作品', attachment: '本版附件', reference: '参考', evidence: '核对依据' }
type Artifact = Snapshot & { kind: 'legacy' | 'snapshot' }
type Source = () => AsyncIterable<Buffer>
type File = Asset & { filename: string }

async function inspect(read: Source) {
  const hash = createHash('sha256')
  let header = Buffer.alloc(0), byteLength = 0
  for await (const chunk of read()) {
    if (header.length < 12) header = Buffer.concat([header, chunk.subarray(0, 12 - header.length)])
    hash.update(chunk)
    byteLength += chunk.length
  }
  return { byteLength, digest: hash.digest('hex'), mediaType: imageType(header) }
}

// Verify before HTTP headers, then verify each replay before closing its data URL.
export async function exportArtifact(dir: string, snapshot: Artifact, original: string,
  images: ReturnType<typeof reportImages> = [], signal?: AbortSignal) {
  const { taskId, draft } = snapshot
  const sources = new Map<string, Source>()
  const assets: File[] = []
  function add(asset: Asset, read: Source) {
    const ext = asset.mediaType === 'image/png' || snapshot.kind === 'legacy' ? asset.mediaType.slice(6)
      : asset.mediaType.startsWith('text/') ? 'txt'
      : asset.mediaType === 'application/json' ? 'json' : 'bin'
    assets.push({ ...asset, filename: `asset-${assets.length + 1}.${ext}` })
    sources.set(asset.id, read)
  }
  for (const asset of draft.assets) {
    signal?.throwIfAborted()
    const read = () => assetChunks(dir, taskId, asset, signal)
    const found = await inspect(read)
    if (found.digest !== asset.digest || found.byteLength !== asset.byteLength ||
        (asset.mediaType === 'image/png' && found.mediaType !== asset.mediaType)) throw Error('资源损坏')
    add(asset, read)
  }
  for (const image of images) {
    signal?.throwIfAborted()
    const read = () => image.read(signal)
    const { byteLength, digest, mediaType } = await inspect(read)
    if (!mediaType) throw Error('历史图片损坏')
    add({ id: `image-${assets.length + 1}`, caption: image.file, relation: 'attachment', byteLength, digest, mediaType }, read)
  }
  async function* encode(asset: File) {
    const decoder = new StringDecoder('base64')
    const hash = createHash('sha256')
    for await (const chunk of sources.get(asset.id)!()) {
      hash.update(chunk)
      yield decoder.write(chunk)
    }
    if (hash.digest('hex') !== asset.digest) throw Error('导出期间资源已改变')
    yield decoder.end()
  }
  return renderHtml(snapshot, original, assets, encode)
}

async function* renderHtml(snapshot: Artifact, original: string, assets: File[], encode: (asset: File) => AsyncIterable<string>) {
  const { taskId, cycle, runId, author, digest, kind, draft } = snapshot
  const { title, sections } = draft
  const legacy = kind === 'legacy'
  const source = legacy ? original : JSON.stringify(draft)
  const filename = legacy ? 'original.txt' : 'original.json'
  const manifest = JSON.stringify({ taskId, cycle, runId, author, digest, kind, original: filename,
    formatVersion: draft.formatVersion, title, sections, assets })
  const checks = [{ filename, digest: contentDigest(source) }, { filename: 'manifest.json', digest: contentDigest(manifest) }, ...assets]
    .map(file => `${file.digest}  ${file.filename}\n`).join('')
  const byId = new Map(assets.map(asset => [asset.id, asset]))
  const shown = new Set<string>()
  async function* figure(asset: File, name: string) {
    if (shown.has(asset.id)) {
      yield `<p><a href="#view-${asset.filename}">${name}</a></p>`
      return
    }
    shown.add(asset.id)
    yield `<figure id="view-${asset.filename}">`
    if (legacy || asset.mediaType === 'image/png') {
      yield `<img alt="${name}" src="data:${asset.mediaType};base64,`
      yield* encode(asset)
      yield '">'
    }
    yield `<figcaption><a href="#${asset.filename}">${name}</a> · ${relations[asset.relation]}${legacy ? '' : ' · ' + escape(asset.caption)}</figcaption></figure>`
  }
  function download(name: string, label: string, text: string) {
    return `<li><a download="${name}" href="data:application/octet-stream;base64,${Buffer.from(text).toString('base64')}">${label}</a></li>`
  }

  yield `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; img-src data:; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title>
<style>
body{margin:auto;max-width:52rem;padding:1rem;color:#20282e;font:1rem/1.75 system-ui,sans-serif;overflow-wrap:anywhere}
a{color:#075986;display:inline-block;max-width:100%}a,summary{padding:.5rem 0;cursor:pointer}h1,h2{line-height:1.35}
section,footer{border-top:1px solid #ccd5da;margin-top:2rem;scroll-margin-top:1rem}
pre{white-space:pre-wrap;font:inherit}pre.code{font: .92rem/1.6 monospace;background:#f3f6f8;padding:1rem}
figure{margin:1em 0}img{display:block;max-width:100%;height:auto}small,figcaption{color:#475967}
</style></head><body><header><small>${legacy ? '原报告' : '作品快照'} · 工作 #${taskId} · ${escape(runId)}</small>
<h1>${escape(title)}</h1></header><nav id="contents" aria-label="目录"><details><summary>目录 · ${sections.length} 个区块</summary><ol>`
  for (const [i, section] of sections.entries()) yield `<li><a href="#section-${i}">${escape(section.title)}</a></li>`
  yield '</ol></details><a href="#downloads">原件与下载</a></nav><main>'
  for (const [i, section] of sections.entries()) {
    yield `<section id="section-${i}"><h2>${escape(section.title)}</h2>`
    if (section.source) yield `<small>原件第 ${section.source.startLine} 至 ${section.source.endLine} 行</small>`
    for (const block of section.blocks) {
      if ('text' in block) yield `<pre class="${block.kind}"><span>${escape(block.text)}</span></pre>`
      else yield* figure(byId.get(block.assetId)!, escape(block.name))
    }
    yield '</section>'
  }
  if (legacy) for (const asset of assets) yield* figure(asset, escape(asset.caption))
  yield `</main><footer id="downloads"><h2>原件与下载</h2><details><summary>查看原件</summary>
<pre class="code"><span>${escape(source)}</span></pre></details><ul>`
  yield download(filename, legacy ? '原报告原文' : '作品原件（JSON）', source)
  yield download('manifest.json', '区块与资源清单', manifest)
  yield download('SHA256SUMS', '校验文件（SHA256SUMS）', checks)
  for (const asset of assets) {
    yield `<li id="${asset.filename}">${relations[asset.relation]} · <a download="${asset.filename}" href="data:application/octet-stream;base64,`
    yield* encode(asset)
    yield `">${escape(asset.caption)}</a> · ${asset.byteLength} 字节</li>`
  }
  yield '</ul><a href="#contents">返回目录</a></footer></body></html>'
}
