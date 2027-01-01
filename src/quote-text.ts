// Offsets are UTF-16 indices into the original text, including on the server.
export function quoteText(text: string, limit = 600) {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')
}
