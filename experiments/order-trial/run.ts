import { hash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'

function publicPath(path: string) {
  if (!isAbsolute(path) || lstatSync(resolve(path)).isSymbolicLink()) throw Error('请用独立公开材料的绝对路径，不能用链接')
  const canonical = realpathSync(path)
  for (const privateDir of [homedir(), process.env.PI_CODING_AGENT_DIR]) {
    if (!privateDir) continue
    const dir = existsSync(privateDir) ? realpathSync(privateDir) : resolve(privateDir)
    if (canonical === sep || (canonical + sep).startsWith(dir + sep) || (dir + sep).startsWith(canonical + sep)) {
      throw Error('材料须独立于主目录和 Pi 配置')
    }
  }
  return canonical
}

function copyA(a: string, project: string) {
  const original = {
    'index.html': '078c64fa0126636efb3ad828af82034260e5572d4d83ba3c5fb189daa34bc18d',
    'data.js': '91b708c941c156efd981eb42bd1ce899b8c9f1a532173bcb71b404b835b50934',
    'orders.js': '156b4f82e94934ce836d76c43c8971b7e396df10600ad64700c9e038417fba9c',
  }
  const files = readdirSync(a)
  if (files.length !== 3 || files.some(name => !Object.hasOwn(original, name))) throw Error('仅接收原版 A 的三个文件')
  mkdirSync(project)
  for (const [name, digest] of Object.entries(original)) {
    const path = join(a, name)
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.nlink !== 1) throw Error(`原版 A 不能是链接：${name}`)
    const bytes = readFileSync(path)
    if (hash('sha256', bytes) !== digest) throw Error(`不是原版 A：${name}`)
    writeFileSync(join(project, name), bytes, { flag: 'wx', mode: 0o400 })
  }
  chmodSync(project, 0o500)
}

async function pin(dir: string, root: string, manifest: string, roles: Record<string, string>) {
  const { readMethodSources, checkHandbook } = await import('../../src/method-package.ts')
  const { registerMethods, selectMethod } = await import('../../src/method-catalog.ts')
  const sources = readMethodSources(root, manifest)
  const skill = 'skills/pstack-poteto-mode'
  const book = `${skill}/playbooks/bug-fix.md`
  if (sources.length !== 1 || sources[0].kind !== 'directory' || sources[0].entry !== `${skill}/SKILL.md`) {
    throw Error('请指定一份完整的 pstack-poteto-mode 包和来源清单')
  }
  const [{ name, revision, disableModelInvocation }] = registerMethods(dir, sources)
  const method = { name, revision }
  const pkg = selectMethod(dir, method)
  const needs = pkg.requirements?.[book]
  if (name !== 'pstack-poteto-mode' || !disableModelInvocation || needs?.worker !== `${skill}/worker.md`) {
    throw Error(`${book} 缺少手动入口或工作者约定`)
  }
  if (!needs.roles?.['bug-fix']) throw Error(`${book} 未声明修复角色模型`)
  const { blockers } = checkHandbook(pkg, book, { roles }, 'denied')
  if (blockers.length) throw Error(blockers.join('；'))
  return method
}

async function checkListing(baseUrl: string, models: string[]) {
  const { Agent, fetch } = await import('undici')
  const direct = new Agent({ maxResponseSize: 1 << 20 })
  try {
    const response = await fetch(`${baseUrl}/models`, { dispatcher: direct, redirect: 'error', signal: AbortSignal.timeout(5000) })
    if (!response.ok) throw Error(`本机模型列表返回 ${response.status}`)
    const { data } = await response.json() as { data?: { id: string }[] }
    if (!Array.isArray(data)) throw Error('无法核实本机模型列表')
    const missing = models.filter(id => !data.some(item => item?.id === id))
    if (missing.length) throw Error(`本机列表缺少模型 ${missing.join('、')}`)
  } finally { await direct.destroy() }
}

async function trial(args: string[]) {
  if (args.length !== 7 || args.some(value => !value.trim())) {
    throw Error('须显式指定 A 目录、公开方法包、来源清单、本机 /v1 地址及负责人、修复、复核模型 ID')
  }
  const [input, root, manifest, baseUrl, lead, developer, reviewer] = args
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/v1$/.exec(baseUrl)
  if (!port || Number(port[1]) > 65535) throw Error('只接受 http://127.0.0.1:<端口>/v1')
  const models = [...new Set([lead, developer, reviewer])]
  if (models.some(id => !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(id))) throw Error('模型 ID 无效')
  if (process.platform !== 'darwin') throw Error('仅在 macOS 原生隔离环境试用')
  const [a, pkg, source] = [input, root, manifest].map(publicPath)
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'order-trial-')))
  const dir = join(temp, 'workbench')
  const agentDir = join(temp, 'pi')
  try {
    mkdirSync(dir)
    mkdirSync(agentDir)
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, { HOME: dir, PATH: '/usr/bin:/bin', PI_CODING_AGENT_DIR: agentDir, TMPDIR: temp })
    const project = join(temp, 'orders-start')
    copyA(a, project)
    const method = await pin(dir, pkg, source, { lead: `lab/${lead}`, 'bug-fix': `lab/${developer}`, reviewer: `lab/${reviewer}` })
    await checkListing(baseUrl, models)
    throw Error('仅有模型列表，未核实推理或交付')
  } finally {
    for (const item of readdirSync(temp, { recursive: true, withFileTypes: true })) {
      if (item.isDirectory()) chmodSync(join(item.parentPath, item.name), 0o700)
    }
    rmSync(temp, { recursive: true })
  }
}

try { await trial(process.argv.slice(2)) }
catch (error) {
  console.error('BLOCKED', error instanceof Error ? error.message : '试用中断')
  process.exitCode = 1
}
