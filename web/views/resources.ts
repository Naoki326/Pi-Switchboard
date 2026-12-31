import { useEffect, useRef, useState } from 'react'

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
