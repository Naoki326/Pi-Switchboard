import { useLayoutEffect, useRef, useState } from 'react'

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
  useLayoutEffect(() => {
    const box = ref.current!
    const pane = box.closest('.art-page')?.getBoundingClientRect()
    const rect = box.getBoundingClientRect()
    const left = Math.max(rect.left, pane?.left ?? 0, 0)
    const top = Math.max(rect.top, pane?.top ?? 0, 0)
    const right = Math.min(rect.right, pane?.right ?? innerWidth, innerWidth)
    const bottom = Math.min(rect.bottom, pane?.bottom ?? innerHeight, innerHeight)
    if (left < right && top < bottom && box.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))) {
      setVisible(true)
    }
    const observer = new IntersectionObserver(entries => setVisible(entries[entries.length - 1].isIntersecting))
    observer.observe(box)
    return () => observer.disconnect()
  }, [])
  return { ref, visible }
}
