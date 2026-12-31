import { createRoot } from 'react-dom/client'
import type { ArtifactDraft } from '../src/artifacts/contract.ts'
import type { Reading } from '../web/reader/useArtifact.ts'
import type { Choice } from '../web/views/ProjectTabs.tsx'
import { ProjectView } from '../web/views/ProjectView.tsx'

const pane = document.querySelector('main')!
const root = createRoot(pane)
const fail = (reason: string) => {
  pane.dataset.error = ['unsupported', 'protocol', 'compute', 'timeout', 'limit', 'selection', 'tree', 'resource', 'missing', 'overflow'].includes(reason) ? reason : 'preview'
}

async function start() {
  const { draft, choice }: { draft: ArtifactDraft; choice: Choice } = await (await fetch('/input')).json()
  const reading: Reading = {
    ...draft, kind: 'snapshot', runId: 'preview', exportUrl: '',
    viewsUrl: id => `/views/${id}?run=preview`, assetUrl: id => `/assets/${encodeURIComponent(id)}`,
    readHints: async () => draft, readSection: async id => draft.sections.find(s => s.id === id)!,
  }
  let replies = 0
  function ready() {
    if (++replies !== 2) return
    requestAnimationFrame(() => requestAnimationFrame(inspect))
  }
  function inspect() {
    const surface = pane.querySelector('.view-surface')
    if (!surface?.getBoundingClientRect().height) return fail('tree')
    if (surface.querySelector('.vs-media [role="status"]')) return fail('resource')
    const visible = [...surface.querySelectorAll('.vs-media')].filter(el => {
      const rect = el.getBoundingClientRect()
      return rect.bottom > 0 && rect.top < innerHeight
    })
    if (!visible.length && !surface.textContent?.trim()) return fail('tree')
    const images = visible.flatMap(el => [...el.querySelectorAll('img')])
    if (images.length < visible.length) return requestAnimationFrame(inspect)
    Promise.all(images.map(image => image.decode())).then(() => {
      if (document.documentElement.scrollWidth > innerWidth) return fail('overflow')
      pane.dataset.ready = String(images.length)
    }, () => fail('resource'))
  }
  // The CLI already reports coverage. There is no reader pane to track later focus changes.
  root.render(<ProjectView reading={reading} choice={choice} coverage={() => {}}
    ready={ready} fail={fail} select={() => fail('selection')} />)
}
window.addEventListener('pagehide', () => root.unmount())
void start().catch(() => fail('preview'))
