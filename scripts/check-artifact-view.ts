import { execFile } from 'node:child_process'
import { constants, mkdtemp, open, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { ArtifactError, parseArtifact } from '../src/artifacts/contract.ts'
import { matchViews, packageLimit, parseViewIndex, parseViewManifest, validateViewPackage, type View } from '../src/artifacts/view-package.ts'

const exec = promisify(execFile)
const index = 'artifact-views/index.json'
const usage = 'node scripts/check-artifact-view.ts <项目目录> <作品 JSON 文件> [视图ID]'

// Use a private, empty Git index: respect ignore rules without loading project Git configuration or hooks.
async function projectFiles(root: string, json: string) {
  const dir = await mkdtemp(join(tmpdir(), 'view-index-'))
  try {
    const git = (...args: string[]) => exec('git', args, { cwd: root, timeout: 3000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } })
    await git('init', '--bare', '--template=', '-q', dir)
    const { stdout } = await git('--git-dir=' + dir, '--work-tree=' + root, '--literal-pathspecs',
      'ls-files', '-z', '--others', '--exclude-standard', '--', json, 'artifact-views')
    return new Set(stdout.split('\0'))
  } finally { await rm(dir, { recursive: true, force: true }) }
}

export async function check(project: string, file: string, requested?: string) {
  const root = await realpath(project)
  const arg = relative(resolve(project), resolve(file))
  const json = !isAbsolute(file) && arg.startsWith('..' + sep) ? relative(project, resolve(project, file)) : arg
  const excluded = (part: string) => part.startsWith('.') || /^(?:auth\.json|.+\.(?:pem|key|pfx))$/i.test(part)
  if (isAbsolute(json) || !json.endsWith('.json') || json.split(sep).some(excluded))
    throw Error('请指定项目内可交付的普通 .json 文件')
  const allowed = await projectFiles(root, json)
  async function read(name: string, limit = packageLimit) {
    const path = join(root, name)
    if (!allowed.has(name) || await realpath(path) !== path) throw Error('文件缺失、被忽略或是链接，请检查 ' + (name === json ? '作品 JSON' : name))
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size > limit || stat.nlink !== 1 || await realpath(path) !== path) throw Error('请使用限额内的普通文件')
      const bytes = Buffer.alloc(stat.size)
      if ((await handle.read(bytes)).bytesRead !== bytes.length) throw Error('文件读取不完整，请重试')
      return bytes
    } finally { await handle.close() }
  }
  const draft = parseArtifact(JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(await read(json, 2 * 1024 * 1024))))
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
  const { matches } = matchViews(views, draft.projections)
  const choices = matches.flatMap(({ projection, ids, selected }) => {
    const view = views.find(v => v.id === (requested ?? selected) && ids.includes(v.id))
    return view ? [{ view, projection }] : []
  })
  const coverage = choices.map(({ view, projection }) => ({ id: view.id, projection,
    path: `artifact-views/${view.id}/${view.entry}`, anchors: draft.projections![projection].anchors }))
  const catalog = views.map(({ id, version, apiMajor, requiredFeatures, accepts, digest }) => ({ id, version, apiMajor, requiredFeatures, accepts, digest }))
  return { draft, sources, choices, report: { catalog, matches, coverage } }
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
    if (!result.choices.length) return finish(1, '没有可选视图。请核对索引 ID、apiMajor=1、requiredFeatures=[] 和投影 schema/版本；有歧义时指定视图 ID')
    previewStart = performance.now()
    stage = 'preview'
    const { preview } = await import('./preview-artifact-view.ts')
    const previews = await preview(result)
    report = { ...report, previews }
    if (previews.some(p => p.error)) return finish(1, '请按投影和窗口检查返回树、资源和协议错误；离线样例请使用正文块作为 dataRef')
    finish(0)
  } catch (e) {
    if (stage === 'preview') return finish(3, '无法启动预览，请检查本机 CHROME、Playwright 和宿主构建依赖')
    if (e instanceof SyntaxError) return finish(1, '请检查作品、索引和清单的 JSON 格式')
    if (e instanceof ArtifactError || e instanceof Error && !('code' in e)) return finish(1, e.message.slice(0, 300))
    finish(1, '请检查项目目录、文件可读性、UTF-8 和本机 Git')
  } finally { clearTimeout(expiry) }
}

if (import.meta.main) await main(process.argv.slice(2))
