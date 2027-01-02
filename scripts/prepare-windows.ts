import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { buildSync } from 'esbuild'

export function bundleWorker(dir: string, outfile: string) {
  buildSync({ entryPoints: [join(dir, 'extension-worker.mjs')], outfile,
    bundle: true, platform: 'node', format: 'esm', define: { PI_BUNDLED_NODE: 'true' }, minify: true,
    external: ['@napi-rs/canvas', '@silvia-odwyer/photon-node'],
    banner: { js: `import { createRequire as makeRequire } from 'node:module'; const require = makeRequire(import.meta.url)` } })
}

const source = join(import.meta.dirname, '..')
const tools = join(source, 'node_modules/.sb-tools')

function prepareTools() {
  mkdirSync(tools, { recursive: true })
  if (realpathSync(tools) !== tools) throw Error('Windows 工具目录不能是链接')
  execFileSync(join(process.env.SystemRoot!, 'System32/icacls.exe'),
    [tools, '/grant:r', '*S-1-15-2-1:(OI)(CI)(RX)'])
}

function prepareBrowser() {
  const chrome = process.env.CHROME
  if (!chrome || !chrome.endsWith('chrome-headless-shell.exe')) throw Error('请让 CHROME 指向 Windows 版 chrome-headless-shell.exe')
  prepareTools()
  cpSync(dirname(realpathSync(chrome)), join(tools, 'browser'), { recursive: true, filter: file => !file.endsWith('.log') })
  cpSync(join(source, 'node_modules/playwright-core'), join(tools, 'browser/node_modules/playwright-core'), { recursive: true })
}

function prepareDevelopment() {
  prepareTools()
  const hash = createHash('sha256').update(readFileSync(join(source, 'package-lock.json'))).digest('hex')
  const deps = join(tools, hash)
  mkdirSync(deps, { recursive: true })
  for (const name of ['package.json', 'package-lock.json']) copyFileSync(join(source, name), join(deps, name))
  const npm = join(dirname(process.execPath), 'node_modules/npm')
  const commands = join(tools, 'commands')
  mkdirSync(commands, { recursive: true })
  for (const name of ['package.json', 'package-lock.json']) copyFileSync(join(import.meta.dirname, 'windows', name), join(commands, name))
  for (const cwd of [commands, deps]) {
    execFileSync(process.execPath, [join(npm, 'bin/npm-cli.js'), 'ci', '--ignore-scripts', '--no-audit', '--no-fund',
      ...cwd === commands ? ['--omit=optional'] : []], { cwd, stdio: 'inherit' })
  }
  cpSync(npm, join(tools, 'npm'), { recursive: true })
  mkdirSync(join(tools, 'bin'), { recursive: true })
  copyFileSync(process.execPath, join(tools, 'bin/node.exe'))
  for (const name of ['windows-command.mjs', 'windows-esbuild.cjs']) copyFileSync(join(source, 'src', name), join(commands, name))
  copyFileSync(join(source, 'src/windows-node.mjs'), join(tools, 'windows-node.mjs'))
  execFileSync('g++.exe', ['-std=c++17', '-municode', '-static', '-O2', join(source, 'src/windows-script.cpp'),
    '-o', join(tools, 'bin/sb-script.exe')], { stdio: 'inherit' })
}

if (import.meta.main && process.platform === 'win32' && process.argv.includes('--browser')) prepareBrowser()
else if (import.meta.main && process.platform === 'win32') {
  const bin = join(import.meta.dirname, '../node_modules/.bin')
  bundleWorker(join(import.meta.dirname, '../src'), join(bin, 'sb-worker.mjs'))
  const launcher = join(bin, 'sb-launch.exe')
  const node = join(bin, 'sb-node.exe')
  execFileSync('g++.exe', ['-std=c++17', '-municode', '-static', '-O2', join(import.meta.dirname, '../src/windows-launch.cpp'),
    '-o', launcher, '-luserenv', '-ladvapi32', '-lole32'], { stdio: 'inherit' })
  // Give packaged processes RX on the private Node copy, never on the installed Node or its directory.
  copyFileSync(process.execPath, node)
  execFileSync(join(process.env.SystemRoot!, 'System32/icacls.exe'), [node, '/grant:r', '*S-1-15-2-1:(RX)'])
  prepareDevelopment()
}
