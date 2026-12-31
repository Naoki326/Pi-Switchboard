import { subscribe } from 'node:diagnostics_channel'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

if (process.env.SWITCHBOARD_LAB !== '1') throw Error('仅限隔离服务')
subscribe('http.server.request.start', ({ request, response }) => {
  if (!request.url.endsWith('/artifact/export')) return
  const start = performance.now()
  response.once('close', () => {
    appendFileSync(join(process.env.SWITCHBOARD_DIR, 'export-rss.jsonl'), JSON.stringify({
      complete: response.writableFinished, elapsed: performance.now() - start, peakKiB: process.resourceUsage().maxRSS,
    }) + '\n')
  })
})
