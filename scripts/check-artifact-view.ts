import { execFile } from 'node:child_process'
import { constants, lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { assetFiles, validateAssetBytes } from '../src/artifacts/assets.ts'
import { ArtifactError, parseArtifact } from '../src/artifacts/contract.ts'
import { packageLimit, parseViewIndex, parseViewManifest, validateViewPackage, viewReport, type View } from '../src/artifacts/view-package.ts'

const exec = promisify(execFile)
const index = 'artifact-views/index.json'
const usage = 'node scripts/check-artifact-view.ts <项目目录> <作品 JSON 文件> [视图ID]'

// Use a private, empty Git index: respect ignore rules without loading project Git configuration or hooks.
async function projectFiles(root: string, names: string[]) {
  const dir = await mkdtemp(join(tmpdir(), 'view-index-'))
  try {
    const git = (...args: string[]) => exec('git', args, { cwd: root, timeout: 3000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } })
    await git('init', '--bare', '--template=', '-q', dir)
    const { stdout } = await git('--git-dir=' + dir, '--work-tree=' + root, '--literal-pathspecs',
      'ls-files', '-z', '--others', '--exclude-standard', '--', ...names)
    return new Set(stdout.split('\0'))
  } finally { await rm(dir, { recursive: true, force: true }) }
}

export async function check(project: string, file: string, requested?: string) {
  const root = await realpath(project)
  const arg = relative(resolve(project), resolve(file))
  const json = (!isAbsolute(file) && arg.startsWith('..' + sep) ? relative(project, resolve(project, file)) : arg).split(sep).join('/')
  const scratch = json.startsWith('.scratch/')
  const local = (name: string) => scratch && name.startsWith('.scratch/')
  function permitted(name: string) {
    const parts = name.split('/')
    if (local(name)) parts.shift()
    return !isAbsolute(name) && !/[:\\\0-\x1f]/.test(name) && parts.every(part => part && !part.startsWith('.') &&
      !/^(?:auth\.json|.+\.(?:pem|key|pfx))$/i.test(part))
  }
  if (!json.endsWith('.json') || !permitted(json)) throw Error('请指定项目内的普通 .json 文件')
  const allowed = await projectFiles(root, scratch ? ['artifact-views'] : [json, 'artifact-views'])
  async function read(name: string, limit = packageLimit) {
    const path = join(root, name)
    if ((!allowed.has(name) && !local(name)) || await realpath(path) !== path) throw Error('文件缺失、被忽略或是链接，请检查 ' + (name === json ? '作品 JSON' : name))
    const before = await lstat(path)
    if (!before.isFile() || before.nlink !== 1 || before.size > limit) throw Error('请使用限额内的普通文件')
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size || stat.nlink !== 1 ||
          await realpath(path) !== path) throw Error('文件已变化，请重试')
      const bytes = Buffer.alloc(stat.size)
      if ((await handle.read(bytes)).bytesRead !== bytes.length) throw Error('文件读取不完整，请重试')
      return bytes
    } finally { await handle.close() }
  }
  const input = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(await read(json, 2 * 1024 * 1024)))
  const wrapped = input && typeof input === 'object' && Object.hasOwn(input, 'draft')
  if (wrapped && Object.keys(input).some(k => k !== 'draft' && k !== 'paths')) throw Error('请只提供 draft 和 paths')
  const draft = parseArtifact(wrapped ? input.draft : input)
  const assets = new Map<string, Buffer>()
  if (wrapped) {
    const files = assetFiles(draft.assets, input.paths)
    if (files.some(({ path }) => !permitted(path))) throw Error('请使用项目内可预览的资源文件')
    const names = files.map(f => f.path).filter(name => !local(name))
    if (names.length) {
      for (const name of await projectFiles(root, names)) allowed.add(name)
    }
    for (const { asset, path } of files) {
      try {
        const bytes = await read(path, asset.byteLength)
        await validateAssetBytes(bytes, asset)
        assets.set(asset.id, bytes)
      } catch { throw Error(`资源 ${asset.id} 校验失败，请检查路径、长度、散列和媒体类型`) }
    }
  }
  const views: View[] = []
  const sources = new Map<string, string>()
  for (const pin of parseViewIndex(await read(index))) {
    const folder = `artifact-views/${pin.id}/`
    const manifest = await read(folder + 'manifest.json')
    const entry = folder + parseViewManifest(pin, manifest).entry
    const bytes = await read(entry)
    views.push(await validateViewPackage(pin, manifest, bytes))
    sources.set(pin.id, bytes.toString())
  }
  const matches = viewReport(views, draft, requested)
  const choices = matches.flatMap(({ projection, selected, issue }) => {
    const view = !issue && views.find(v => v.id === selected)
    return view ? [{ view, projection }] : []
  })
  const coverage = choices.map(({ view, projection }) => ({ id: view.id, projection,
    path: `artifact-views/${view.id}/${view.entry}`, anchors: draft.projections![projection].anchors }))
  const catalog = views.map(({ id, version, apiMajor, requiredFeatures, accepts, digest }) => ({ id, version, apiMajor, requiredFeatures, accepts, digest }))
  return { draft, assets, sources, choices, report: { catalog, matches, coverage } }
}

async function main(args: string[]) {
  const start = performance.now()
  let stage = 'compatibility', previewStart: number | undefined
  let report = {}
  const finish = (code: number, error?: string) => {
    const end = performance.now()
    console.log(JSON.stringify({ ok: !code, stage, error, compatibilityMs: (previewStart ?? end) - start,
      previewMs: previewStart === undefined ? null : end - previewStart, ...report }))
    process.exitCode = code
  }
  const expiry = setTimeout(() => { finish(3, '检查超时，请拆分样例或检查浏览器'); process.exit(3) }, 30000)
  try {
    if (args.length < 2 || args.length > 3 || args.some(a => !a)) return finish(2, usage)
    const result = await check(args[0], args[1], args[2])
    report = result.report
    if (!result.report.matches.length) return finish(1, '没有投影，请添加 projections 或保留通用正文')
    if (!result.choices.length) return finish(1, '没有可选视图，请按 matches 中的 issue 修正；有歧义时指定视图 ID')
    previewStart = performance.now()
    stage = 'preview'
    const { preview } = await import('./preview-artifact-view.ts')
    const previews = await preview(result)
    report = { ...report, previews }
    if (result.report.matches.some(m => m.issue)) return finish(1, '部分投影未通过，请按 matches 中的 issue 修正后重试')
    if (previews.some(p => p.error)) return finish(1, '请按投影和窗口检查返回树、资源和协议错误；资源样例请提供 {draft, paths}')
    finish(0)
  } catch (e) {
    if (stage === 'preview') return finish(3, '无法启动预览，请检查本机 CHROME、Playwright 和宿主构建依赖')
    if (e instanceof SyntaxError) return finish(1, '请检查作品、索引和清单的 JSON 格式')
    if (e instanceof ArtifactError || e instanceof Error && !('code' in e)) return finish(1, e.message.slice(0, 300))
    finish(1, '请检查项目目录、文件可读性、UTF-8 和本机 Git')
  } finally { clearTimeout(expiry) }
}

if (import.meta.main) await main(process.argv.slice(2))
