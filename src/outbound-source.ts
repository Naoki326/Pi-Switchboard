// Only fold the IPv4-mapped prefix. A DNS name can identify a different
// provider even when it resolves to the same host. Never rewrite the request.
export function outboundSource(target: string | URL) {
  const url = new URL(target)
  // URL serializes both dotted and hexadecimal mapped literals as two words.
  const mapped = /^\[::ffff:([\da-f]+):([\da-f]+)\]$/.exec(url.hostname)
  if (mapped) {
    const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16)
    url.hostname = [high >> 8, high & 255, low >> 8, low & 255].join('.')
  }
  return url.origin
}
