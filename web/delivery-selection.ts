import type { Element as MarkdownElement, Root } from 'hast'

// Preserve parser offsets without wrapping text nodes or changing browser selection.
export function sourceOffsets() {
  function visit(node: MarkdownElement) {
    if (node.children.some(child => child.type === 'text')) {
      node.properties['data-source-offsets'] = node.children.map(child => child.position?.start.offset).join(',')
    }
    for (const child of node.children) if (child.type === 'element') visit(child)
  }
  return (tree: Root) => {
    for (const child of tree.children) if (child.type === 'element') visit(child)
  }
}

// Keep the original outside the DOM. Rendered Markdown may omit syntax or collapse spaces.
const outputs = new WeakMap<Element, string>()

export function deliveryOutput(text: string) {
  return (element: HTMLElement | null) => {
    if (element) outputs.set(element, text)
  }
}

export function deliveryStart(node: Element, range: Range, excerpt: string) {
  const report = node.closest('[data-context-section="delivery"]')
  const output = report && outputs.get(report)
  const block = node.closest<HTMLElement>('[data-source-line], [data-context-line], .art-plain')
  if (!output || !block) return
  const selected = range.toString()
  const trim = selected.length - selected.trimStart().length
  const first = range.startContainer
  const offsets = first.parentElement?.dataset.sourceOffsets
  if (first.nodeType === Node.TEXT_NODE && offsets) {
    const index = Array.prototype.indexOf.call(first.parentNode!.childNodes, first)
    const offset = offsets.split(',')[index]
    const start = Number(offset) + range.startOffset + trim
    if (offset && output.startsWith(excerpt, start)) return start
  }
  const line = Number(block.dataset.sourceLine ?? block.dataset.contextLine ?? 1)
  let base = 0
  for (let i = 1; i < line; i++) {
    const next = output.indexOf('\n', base)
    if (next < 0) return
    base = next + 1
  }
  const prefix = new Range()
  prefix.selectNodeContents(block)
  prefix.setEnd(range.startContainer, range.startOffset)
  const before = prefix.toString()
  const start = base + before.length + trim
  if (output.startsWith(before, base) && output.startsWith(excerpt, start)) return start

  // Headings, list markers and summary labels aren't part of the selected text node.
  const text = range.startContainer.textContent
  if (!text || range.startContainer.nodeType !== Node.TEXT_NODE) return
  const end = output.indexOf('\n', base)
  const source = output.slice(base, end < 0 ? undefined : end)
  const offset = source.indexOf(text)
  if (offset < 0 || offset !== source.lastIndexOf(text)) return
  const position = base + offset + range.startOffset + trim
  if (output.startsWith(excerpt, position)) return position
}
