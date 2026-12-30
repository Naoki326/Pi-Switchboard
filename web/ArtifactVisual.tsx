import { useMemo, useState } from 'react'
import { parseVisual, validVisual, type Visual } from './artifact.ts'

export function ArtifactVisual({ visual }: { visual: Visual }) {
  const [failed, fail] = useState(false)
  const safe = useMemo(() => validVisual(visual), [visual])
  if (!safe) return null
  if (visual.type === 'gallery') return <section className="art-gallery" aria-label={visual.title}>
    <h3>{visual.title}</h3>
    {failed ? <p>图片无法解码，请核对原文。</p> : <div>{visual.images.map(({ src, caption }, i) =>
      <figure key={i}>
        <img src={src} alt={caption} loading="lazy" decoding="async" onError={() => fail(true)}/>
        <figcaption>{caption}</figcaption>
      </figure>)}</div>}
  </section>
  const max = Math.max(...visual.items.map(item => item.value))
  return <figure className="art-chart">
    <figcaption>{visual.title}</figcaption>
    <dl>{visual.items.map(({ label, value }, i) => <div key={i}>
      <dt>{label}</dt><dd>{value} {visual.unit}</dd>
      <div aria-hidden="true"><i style={{ width: (max ? value / max * 100 : 0) + '%' }}/></div>
    </div>)}</dl>
  </figure>
}

export function EmbeddedVisual({ text }: { text: string }) {
  const visual = useMemo(() => parseVisual(text), [text])
  if (!visual) return <pre><code>{text}</code></pre>
  return <div className="art-visual">
    <ArtifactVisual visual={visual}/>
    <details><summary>查看图示原文</summary><pre><code>{text}</code></pre></details>
  </div>
}
