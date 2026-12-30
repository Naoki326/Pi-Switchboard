import { once } from 'node:events'
import net from 'node:net'

// Host positive control: connection failure must fail the test, not count as isolation.
export async function tcpControl(host: string, port: number, timeout: number) {
  const socket = net.connect({ host, port, signal: AbortSignal.timeout(timeout) })
  try {
    await once(socket, 'connect')
    return socket.remoteAddress!
  } finally { socket.destroy() }
}
