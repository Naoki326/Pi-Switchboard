import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { bundleWorker } from '../scripts/prepare-windows.ts'

export function installWorker(dir: string) {
  const worker = join(dir, 'probe.mjs')
  bundleWorker(dir, worker)
  writeFileSync(join(dir, 'windows-sandbox.ts'), `
    export { runWindows } from '${new URL('../src/windows-sandbox.ts', import.meta.url)}'
    export const windowsWorker = ${JSON.stringify(worker)}`)
}
