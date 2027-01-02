import { execFileSync } from 'node:child_process'
import { copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildSync } from 'esbuild'

export function bundleWorker(dir: string, outfile: string) {
  buildSync({ entryPoints: [join(dir, 'extension-worker.mjs')], outfile,
    bundle: true, platform: 'node', format: 'esm', define: { PI_BUNDLED_NODE: 'true' }, minify: true,
    external: ['@napi-rs/canvas', '@silvia-odwyer/photon-node'],
    banner: { js: `import { createRequire as makeRequire } from 'node:module'; const require = makeRequire(import.meta.url)` } })
}

if (import.meta.main && process.platform === 'win32') {
  const bin = join(import.meta.dirname, '../node_modules/.bin')
  bundleWorker(join(import.meta.dirname, '../src'), join(bin, 'sb-worker.mjs'))
  const launcher = join(bin, 'sb-launch.exe')
  const node = join(bin, 'sb-node.exe')
  execFileSync('g++.exe', ['-std=c++17', '-municode', '-static', '-O2', join(import.meta.dirname, '../src/windows-launch.cpp'),
    '-o', launcher, '-luserenv', '-ladvapi32', '-lole32'], { stdio: 'inherit' })
  // Give packaged processes RX on the private Node copy, never on the installed Node or its directory.
  copyFileSync(process.execPath, node)
  execFileSync(join(process.env.SystemRoot!, 'System32/icacls.exe'), [node, '/grant:r', '*S-1-15-2-1:(RX)'])
}
