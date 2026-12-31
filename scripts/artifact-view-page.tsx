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
  // ProjectView notifies once for mount, then for the first ResizeObserver update.
  let replies = 0
  function ready() {
    if (++replies !== 2) return
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const surface = pane.querySelector('.view-surface')
      if (surface?.querySelector('.vs-media')) return fail('resource')
      if (!surface?.getBoundingClientRect().height || !surface.textContent?.trim()) return fail('tree')
      if (document.documentElement.scrollWidth > innerWidth) return fail('overflow')
      pane.dataset.ready = 'true'
    }))
  }
  root.render(<ProjectView reading={reading} choice={choice} ready={ready} fail={fail} select={() => fail('selection')} />)
}
window.addEventListener('pagehide', () => root.unmount())
void start().catch(() => fail('preview'))
