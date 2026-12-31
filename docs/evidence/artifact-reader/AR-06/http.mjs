import { subscribe } from 'node:diagnostics_channel'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

if (process.env.SWITCHBOARD_LAB !== '1') throw Error('仅限隔离服务')
subscribe('http.server.request.start', ({ request, response }) => {
  const key = new URL(request.url, 'http://localhost').searchParams.get('probe')
  if (!key) return
  const start = performance.now()
  if (key.startsWith('cold')) response.setHeader('Connection', 'close')
  response.once('finish', () => appendFileSync(join(process.env.SWITCHBOARD_DIR, 'http.jsonl'),
    JSON.stringify([key, response.statusCode, response.getHeader('content-length'), +(performance.now() - start).toFixed(3), request.socket.remotePort]) + '\n'))
})
