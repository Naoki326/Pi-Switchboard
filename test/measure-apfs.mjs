import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { openApfsStorage, prepareApfsStorage } from '../src/apfs-storage.ts'

const run = (file, ...args) => execFileSync(file, args, {
  timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}).trim()
const sizes = { 'atlas.bin': 128, 'video.bin': 128, 'textures.bin': 128, 'a.dat': 4, 'b.dat': 4 }
const files = Object.keys(sizes)
const payload = (file, version = 0) => createHash('shake256', { outputLength: sizes[file] * 2 ** 20 })
  .update(`switchboard-70:${file}:${version}`).digest()
const sha = data => createHash('sha256').update(data).digest('hex')

// Seatbelt rounds statfs. Consume only fresh samples from the independent /bin/df observer.
function observer(report) {
  const input = createInterface({ input: process.stdin })
  let rows = []
  input.on('line', line => {
    if (line.startsWith('/dev/')) rows.push(line)
  })
  async function sample(stage) {
    rows = []
    const until = Date.now() + 4000
    while (rows.length < 7 && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 25))
    assert.ok(rows.length >= 7, 'missing external df -k -T apfs feed')
    const raw = rows.slice(-5)
    const values = raw.map(line => {
      const [device, , used] = line.split(/\s+/)
      assert.equal(device, report.device)
      assert.ok(Number.isSafeInteger(Number(used)))
      return Number(used)
    })
    const usedKiB = values.sort((a, b) => a - b)[2]
    report.samples.push({ stage, time: new Date().toISOString(), usedKiB, raw })
    console.log(stage, usedKiB)
  }
  return { sample, close: () => input.close() }
}

// New regular files, userspace buffers only. No copyfile, cp, hard links or reflinks.
async function independent(project, root) {
  const work = await mkdtemp(join(root, 'full-'))
  for (const file of files) {
    await writeFile(join(work, file), await readFile(join(project, file)), { flag: 'wx', flush: true })
  }
  return { work, close: () => rm(work, { recursive: true }) }
}

// Same Darwin ATTR_CMNEXT_CLONEID query as #67. Capture before any edits.
function cloneIds(path) {
  const ids = run('/usr/bin/python3', '-I', '-S', '-c', `
import ctypes, os, struct, sys
lib = ctypes.CDLL(None, use_errno=True)
attrs = struct.pack('HHIIIII', 5, 0, 0x80000000, 0, 0, 0, 0x100)
for path in sys.argv[1:]:
    buf = ctypes.create_string_buffer(32)
    if lib.getattrlist(os.fsencode(path), attrs, buf, len(buf), 0x20):
        raise OSError(ctypes.get_errno(), path)
    mask, clone = struct.unpack_from('=IQ', buf.raw, 20)
    assert mask & 0x100 and clone
    print(clone)
`, ...files.map(file => join(path, file))).split('\n')
  assert.equal(ids.length, files.length)
  return Object.fromEntries(files.map((file, index) => [file, ids[index]]))
}

async function manifest(path) {
  assert.deepEqual((await readdir(path)).sort(), [...files].sort())
  const result = {}
  for (const file of files) result[file] = sha(await readFile(join(path, file)))
  return result
}

export async function measure() {
  assert.equal(process.platform, 'darwin')
  const root = await mkdtemp(join(tmpdir(), 'measure-'))
  const project = join(root, 'project'), dir = join(root, 'data')
  const df = run('/bin/df', '-k', '-T', 'apfs', root)
  const report = {
    macOS: run('/usr/bin/sw_vers'), chip: run('/usr/sbin/sysctl', '-n', 'machdep.cpu.brand_string'),
    node: process.version, arch: process.arch, git: run('/usr/bin/git', '--version'),
    python: run('/usr/bin/python3', '--version'), device: df.split('\n')[1].split(/\s+/)[0],
    sizesMiB: sizes, samples: [],
  }
  const { sample, close } = observer(report)
  try {
    await mkdir(project)
    await mkdir(dir)
    await sample('empty')
    for (const file of files) await writeFile(join(project, file), payload(file), { flag: 'wx', flush: true })
    report.original = await manifest(project)
    report.sourceIds = cloneIds(project)
    await sample('source')
    const baseline = await prepareApfsStorage(dir, randomUUID(), project)
    report.tree = baseline.revision.tree
    try {
      await sample('prepared')
      for (const group of ['clone', 'full']) {
        const open = () => group === 'clone' ? openApfsStorage(dir, randomUUID(), project, baseline.revision)
          : independent(project, root)
        await sample(group + 'Before')
        const copies = [await open()]
        try {
          await sample(group + 'One')
          const more = await Promise.allSettled([open(), open(), open()])
          for (const item of more) if (item.status === 'fulfilled') copies.push(item.value)
          for (const item of more) if (item.status === 'rejected') throw item.reason
          for (const { work } of copies) {
            assert.equal((await stat(work)).dev, (await stat(project)).dev)
            assert.deepEqual(await manifest(work), report.original)
          }
          report[group + 'Ids'] = copies.map(({ work }) => cloneIds(work))
          await sample(group + 'Many')
          report[group] = []
          for (const [i, { work }] of copies.entries()) {
            const expected = {}
            for (const file of ['a.dat', 'b.dat']) {
              const bytes = payload(file, i + 1)
              await writeFile(join(work, file), bytes, { flush: true })
              expected[file] = sha(bytes)
            }
            report[group].push({ a: expected['a.dat'], b: expected['b.dat'] })
            await sample(group + 'Edit' + (i + 1))
          }
          for (const [i, { work }] of copies.entries()) {
            const { a, b } = report[group][i]
            assert.deepEqual(await manifest(work), { ...report.original, 'a.dat': a, 'b.dat': b })
          }
          assert.deepEqual(await manifest(project), report.original)
          await sample(group + 'Edited')
        } finally {
          await Promise.all(copies.map(copy => copy.close()))
        }
        await sample(group + 'Closed')
      }
    } finally {
      await baseline.close()
    }
    await sample('historyOnly')
    await rm(dir, { recursive: true })
    await sample('sourceOnly')
    await rm(project, { recursive: true })
    await sample('clean')
    return report
  } finally {
    close()
    await rm(root, { recursive: true, force: true })
  }
}
