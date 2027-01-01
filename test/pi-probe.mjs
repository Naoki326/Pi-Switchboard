import { readFileSync, readdirSync } from 'node:fs'
import { Socket } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'

export default function (pi) {
  const bridge = new Socket({ fd: 5, readable: true, writable: true })
  pi.on('session_start', () => {
    createInterface({ input: bridge }).on('line', line => {
      const { nonce } = JSON.parse(line)
      const { version } = JSON.parse(readFileSync(join(process.argv[1], '../../../package.json')))
      process.stderr.write('diagnostic only\n')
      bridge.write(JSON.stringify({ nonce, version, tools: pi.getActiveTools(), files: readdirSync('.'),
        pid: process.pid, cwd: process.cwd(), stream: typeof createAssistantMessageEventStream }) + '\n')
    })
  })
}
