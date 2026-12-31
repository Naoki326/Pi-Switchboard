import { readAsset } from './assets.ts'
import { contentDigest, type Snapshot } from './store.ts'

const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;')

const relations = { work: '作品', attachment: '本版附件', reference: '参考', evidence: '核对依据' }

export async function exportArtifact(dir: string, snapshot: Snapshot & { kind: 'legacy' | 'snapshot' }, original: string): Promise<Buffer> {
  const { taskId, cycle, runId, author, digest, kind, draft } = snapshot
  const { title, sections } = draft
  const legacy = kind === 'legacy'
  const source = legacy ? original : JSON.stringify(draft)
  const filename = legacy ? 'original.txt' : 'original.json'
  const assets = draft.assets.map((asset, i) => {
    const ext = asset.mediaType === 'image/png' ? 'png' : asset.mediaType.startsWith('text/') ? 'txt'
      : asset.mediaType === 'application/json' ? 'json' : 'bin'
    return { ...asset, filename: `asset-${i + 1}.${ext}` }
  })
  const manifest = JSON.stringify({ taskId, cycle, runId, author, digest, kind, original: filename,
    formatVersion: draft.formatVersion, title, sections, assets })
  const checks = [{ filename, digest: contentDigest(source) }, { filename: 'manifest.json', digest: contentDigest(manifest) }, ...assets]
    .map(file => `${file.digest}  ${file.filename}\n`).join('')

  // Reserve both image and download slots. Encode one verified asset at a time,
  // without building a document-sized JS string or retaining all the inputs.
  const slots = new Map(assets.map(asset => [asset.id, { asset, shown: false, offsets: [] as number[] }]))
  const parts: { offset: number; text: string }[] = []
  let size = 0
  function add(text: string) {
    parts.push({ offset: size, text })
    size += Buffer.byteLength(text)
  }
  function reserve(id: string) {
    const slot = slots.get(id)!
    slot.offsets.push(size)
    size += 4 * Math.ceil(slot.asset.byteLength / 3)
  }
  function download(name: string, label: string, text: string) {
    add(`<li><a download="${name}" href="data:application/octet-stream;base64,${Buffer.from(text).toString('base64')}">${label}</a></li>`)
  }

  add(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; img-src data:; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title>
<style>
body{margin:auto;max-width:52rem;padding:1rem;color:#20282e;font:1rem/1.75 system-ui,sans-serif;overflow-wrap:anywhere}
a{color:#075986;display:inline-block;max-width:100%}a,summary{padding:.5rem 0;cursor:pointer}h1,h2{line-height:1.35}
section,footer{border-top:1px solid #ccd5da;margin-top:2rem;scroll-margin-top:1rem}
pre{white-space:pre-wrap;font:inherit}pre.code{font: .92rem/1.6 monospace;background:#f3f6f8;padding:1rem}
figure{margin:1em 0}img{display:block;max-width:100%;height:auto}small,figcaption{color:#475967}
</style></head><body><header><small>${legacy ? '原报告' : '作品快照'} · 工作 #${taskId} · ${escape(runId)}</small>
<h1>${escape(title)}</h1></header><nav id="contents" aria-label="目录"><details><summary>目录 · ${sections.length} 个区块</summary><ol>`)
  for (const [i, section] of sections.entries()) add(`<li><a href="#section-${i}">${escape(section.title)}</a></li>`)
  add('</ol></details><a href="#downloads">原件与下载</a></nav><main>')
  for (const [i, section] of sections.entries()) {
    add(`<section id="section-${i}"><h2>${escape(section.title)}</h2>`)
    if (section.source) add(`<small>原件第 ${section.source.startLine} 至 ${section.source.endLine} 行</small>`)
    for (const block of section.blocks) {
      if ('text' in block) {
        add(`<pre class="${block.kind}"><span>${escape(block.text)}</span></pre>`)
        continue
      }
      const slot = slots.get(block.assetId)!
      const { asset } = slot
      const name = escape(block.name)
      if (slot.shown) {
        add(`<p><a href="#view-${asset.filename}">${name}</a></p>`)
        continue
      }
      slot.shown = true
      add(`<figure id="view-${asset.filename}">`)
      if (asset.mediaType === 'image/png') {
        add(`<img alt="${name}" src="data:image/png;base64,`)
        reserve(asset.id)
        add('">')
      }
      add(`<figcaption><a href="#${asset.filename}">${name}</a> · ${relations[asset.relation]} · ${escape(asset.caption)}</figcaption></figure>`)
    }
    add('</section>')
  }
  add(`</main><footer id="downloads"><h2>原件与下载</h2><details><summary>查看原件</summary>
<pre class="code"><span>${escape(source)}</span></pre></details><ul>`)
  download(filename, legacy ? '原报告原文' : '作品原件（JSON）', source)
  download('manifest.json', '区块与资源清单', manifest)
  download('SHA256SUMS', '校验文件（SHA256SUMS）', checks)
  for (const asset of assets) {
    add(`<li id="${asset.filename}">${relations[asset.relation]} · <a download="${asset.filename}" href="data:application/octet-stream;base64,`)
    reserve(asset.id)
    add(`">${escape(asset.caption)}</a> · ${asset.byteLength} 字节</li>`)
  }
  add('</ul><a href="#contents">返回目录</a></footer></body></html>')

  const html = Buffer.alloc(size)
  for (const { offset, text } of parts) html.write(text, offset)
  for (const { asset, offsets } of slots.values()) {
    const encoded = (await readAsset(dir, taskId, asset)).toString('base64')
    for (const start of offsets) html.write(encoded, start, 'ascii')
  }
  return html
}
