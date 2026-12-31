import { useEffect, useLayoutEffect, useRef, useState } from 'react'

export function usePaneVisibility() {
  const ref = useRef<HTMLDivElement>(null)
  const [hidden, setHidden] = useState(false)
  useLayoutEffect(() => {
    const surface = ref.current!
    const pages = surface.closest('.art-pages')
    if (!pages) return
    const update = () => setHidden(getComputedStyle(surface).visibility === 'hidden')
    update()
    const observer = new MutationObserver(update)
    observer.observe(pages, { attributeFilter: ['class', 'data-layout', 'data-main'] })
    window.addEventListener('resize', update)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [])
  return { ref, hidden }
}

export function useVisibleMedia() {
  const ref = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const observer = new IntersectionObserver(entries => setVisible(entries[entries.length - 1].isIntersecting))
    observer.observe(ref.current!)
    return () => observer.disconnect()
  }, [])
  return { ref, visible }
}
