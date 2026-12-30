import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  rmSync, statfsSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { openWorkspace } from '../../src/development.ts'
import { checkoutRevision } from '../../src/versions.ts'
import { check } from './check-storage.mjs'

const root = '/var/tmp'
const project = join(root, 'project')
const store = join(root, 'store')
const assetBytes = 128 * 1024 ** 2
const concurrency = 4
const page = id => `<a href="asset.bin">version ${id}</a>`.padEnd(4095) + '\n'
const sha = data => createHash('sha256').update(data).digest('hex')
const exec = promisify(execFile)
const command = (file, ...args) => execFileSync(file, args, { encoding: 'utf8' }).trim()

// This namespace's /var/tmp contains only the fixture, its private history and
// live workspaces. Flush only our own files, not other users of the volume.
function sample() {
  const assets = []
  function allocated(path, temp) {
    const fd = openSync(path, 'r')
    try { fsyncSync(fd) } finally { closeSync(fd) }
    const st = statSync(path)
    let bytes = st.blocks * 512
    if (st.isDirectory()) {
      for (const name of readdirSync(path)) bytes += allocated(join(path, name), temp)
    } else if (temp && path.endsWith('/asset.bin')) {
      assets.push({ ino: st.ino, links: st.nlink, blocks: st.blocks })
    }
    return bytes
  }
  let projectBytes = 0, historyBytes = 0, tempBytes = 0, assetTreeBytes = 0
  for (const name of readdirSync(root)) {
    const path = join(root, name)
    if (path === project) projectBytes = allocated(path, false)
    else if (path === store) historyBytes = allocated(path, false)
    else {
      const count = assets.length
      const bytes = allocated(path, true)
      tempBytes += bytes
      if (assets.length > count) assetTreeBytes += bytes
    }
  }
  const { bsize, bavail, bfree } = statfsSync(root)
  return { available: bavail * bsize, bavail, bfree, projectBytes, historyBytes, tempBytes, assetTreeBytes, assets }
}

// Independent Git inflation from the same tree into a fresh ext4 directory
// and private index per Run. No clone, cp, link or shared checkout directory.
async function fullCopy(revision) {
  const dir = mkdtempSync(join(root, 'full-'))
  const cwd = join(dir, 'files')
  mkdirSync(cwd)
  const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_DIR: join(store, 'development', revision.root), GIT_WORK_TREE: cwd, GIT_INDEX_FILE: join(dir, 'index') }
  const git = async (...args) => (await exec('git', args, { cwd, env })).stdout
  await checkoutRevision(git, revision)
  return {
    async command(script) { return { code: 0, text: (await exec('/bin/bash', ['-ec', script], { cwd })).stdout } },
    write(name, data) { writeFileSync(join(cwd, name), data) },
    close() { rmSync(dir, { recursive: true }) },
  }
}

async function run(open, fsType, assetSha) {
  const stages = { before: sample(), views: [] }
  const live = []
  async function verify(ws, id) {
    const { code, text } = await ws.command('stat -f -c %T . && sha256sum *')
    assert.equal(code, 0, text)
    assert.equal(text, `${fsType}\n${assetSha}  asset.bin\n${sha(page(id))}  index.html\n`)
    const [type, asset, html] = text.split('\n')
    return { type, asset: asset.split(' ')[0], page: html.split(' ')[0] }
  }
  async function add() {
    const ws = await open()
    live.push(ws)
    return verify(ws, 0)
  }
  try {
    stages.views.push(await add())
    stages.one = sample()
    stages.views.push(...await Promise.all(Array.from({ length: concurrency - 1 }, add)))
    stages.many = sample()
    await Promise.all(live.map((ws, i) => ws.write('index.html', page(i + 1))))
    stages.afterWrites = await Promise.all(live.map((ws, i) => verify(ws, i + 1)))
    stages.edited = sample()
  } finally { await Promise.all(live.map(ws => ws.close())) }
  stages.closed = sample()
  return stages
}

async function measure() {
  assert.equal(command('findmnt', '-n', '-o', 'FSTYPE', '-T', root), 'ext4')
  const environment = {
    started: new Date().toISOString(), kernel: command('uname', '-srmo'),
    os: readFileSync('/etc/os-release', 'utf8').match(/^PRETTY_NAME=(.*)$/m)[1].replaceAll('"', ''),
    mount: command('findmnt', '-n', '-o', 'TARGET,SOURCE,FSTYPE,OPTIONS', '-T', root),
    node: process.version, bwrap: command('bwrap', '--version'), git: command('git', '--version'),
    blockBytes: statfsSync(root).bsize,
  }
  const empty = sample()
  mkdirSync(project)
  const asset = createHash('shake256', { outputLength: assetBytes }).update('switchboard #76').digest()
  const assetSha = sha(asset)
  const gzipBytes = gzipSync(asset, { level: 1 }).length
  writeFileSync(join(project, 'asset.bin'), asset)
  writeFileSync(join(project, 'index.html'), page(0))
  const preparation = { before: sample() }
  mkdirSync(store)
  const seed = await openWorkspace(store, randomUUID(), project)
  let revision
  try {
    revision = await seed.snapshot()
    preparation.seed = sample()
  } finally { await seed.close() }
  preparation.ready = sample()
  const full = await run(() => fullCopy(revision), command('stat', '-f', '-c', '%T', root), assetSha)
  const overlay = await run(() => openWorkspace(store, randomUUID(), project, revision), 'overlayfs', assetSha)
  assert.equal(sha(readFileSync(join(project, 'asset.bin'))), assetSha)
  assert.equal(readFileSync(join(project, 'index.html'), 'utf8'), page(0))
  rmSync(store, { recursive: true })
  rmSync(project, { recursive: true })
  return { environment, assetBytes, assetSha, gzipBytes, tree: revision.tree, concurrency,
    pageBytes: Buffer.byteLength(page(0)), buildBytes: 0, empty, preparation, full, overlay, discarded: sample() }
}

// A private bind mount isolates attribution without moving data off ext4.
if (!process.argv[2]) {
  const dir = mkdtempSync(join(root, 'storage76-'))
  try {
    execFileSync('unshare', [...(process.getuid() ? ['--user', '--map-root-user'] : []),
      '--mount', '--propagation', 'private', '--', '/bin/bash', '-ec',
      'mount --bind "$1" /var/tmp; exec "$2" "$3" "$4"', 'storage', dir, process.execPath,
      import.meta.filename, String(statSync(dir).ino)], { cwd: '/', stdio: 'inherit' })
  } finally { rmSync(dir, { recursive: true }) }
} else {
  assert.equal(String(statSync(root).ino), process.argv[2])
  assert.deepEqual(readdirSync(root), [])
  const result = await measure()
  console.log(JSON.stringify(result, null, 2))
  check(result)
}
