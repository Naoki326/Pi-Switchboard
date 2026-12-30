import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { openWorkspace, type MergeDraft, type Workspace } from './development.ts'
import type { Revision } from './model.ts'
import { readGateway, type Gateway } from './release-gateway.ts'

// Executed only in the disconnected developer environment, against an empty
// data directory. The proxy reproduces the public path, not production auth.
const smoke = (prefix: string) => `
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
const child = fork('src/server.ts', {execArgv:[],env:{...process.env,PORT:'0',SWITCHBOARD_DIR:'/tmp/release-check'}})
const upstream = await Promise.race([once(child,'message').then(([url])=>url),once(child,'exit').then(()=>{throw Error('服务未就绪')})])
const prefix = ${JSON.stringify(prefix)}
const proxy = createServer(async (req,res) => {
  if (!req.url.startsWith(prefix)) return res.writeHead(404).end()
  const r = await fetch(upstream + req.url.slice(prefix.length - 1))
  res.writeHead(r.status,{'content-type':r.headers.get('content-type') || 'text/plain'})
  res.end(Buffer.from(await r.arrayBuffer()))
})
proxy.listen(0,'127.0.0.1'); await once(proxy,'listening')
const url = 'http://127.0.0.1:' + proxy.address().port + prefix
const browser = await chromium.launch({executablePath:process.env.CHROME})
try {
  const page = await browser.newPage()
  const failed = []
  page.on('pageerror',e=>failed.push(e.message))
  page.on('request',r=>{if (r.url().startsWith('http') && !r.url().startsWith(url)) failed.push(r.url())})
  const desk = page.waitForResponse(url+'api/desk')
  await page.goto(url)
  assert.equal((await (await desk).json()).lab,false)
  await page.getByText('我的一天',{exact:true}).first().waitFor({state:'attached',timeout:10000})
  assert.deepEqual(failed,[])
} finally { await browser.close(); proxy.close(); child.disconnect() }
`

async function validate(box: Workspace, gateway?: Gateway, signal?: AbortSignal) {
  const prefix = gateway ? new URL(gateway.entry).pathname : '/'
  const checks = 'npm run check && npm run build && node --test test/mindmap.test.ts test/release.test.ts'
  const result = await box.command(`${checks} && node --input-type=module <<'SMOKE'\n${smoke(prefix)}\nSMOKE`, signal, 300, bytes => process.stdout.write(bytes))
  if (result.code) throw Error('隔离类型检查、构建、回归或浏览器验证失败。')
}

// Re-open the immutable result: neither temporary test outputs nor a dirty
// workspace may stand in for what the user will actually be asked to publish.
export async function verifyRepair(dir: string, project: string, revision: Revision, signal: AbortSignal) {
  const box = await openWorkspace(dir, crypto.randomUUID(), project, revision)
  try {
    const markers = await box.command("grep -rlIE '^([<]{7} SWITCHBOARD_CURRENT|[|]{7} SWITCHBOARD_BASE|[>]{7} SWITCHBOARD_DELIVERY)' -- .", signal)
    if (markers.code === 0) throw Error('仍有未解决的合并标记：' + markers.text.trim())
    if (markers.code !== 1) throw Error('未能核对合并标记')
    await validate(box, readGateway(dir), signal)
  } finally { await box.close() }
}

export async function checkStage(stage: string, work: string, source?: MergeDraft['original'], gateway?: Gateway) {
  // The serving process uses the installed dependencies. Never run a new
  // package lifecycle script on the host or start with a stale dependency set.
  const lock = source ? source.get('package-lock.json')?.data : await readFile(join(stage,'package-lock.json'))
  if (!lock || !(await readFile('package-lock.json')).equals(lock)) {
    throw Error('依赖锁文件已变化，请先在宿主更新并核对依赖。')
  }
  // Candidate builds consume the same in-memory source as the experiment,
  // not a second scan filtered by the merged project's .gitignore.
  if (!source) await promisify(execFile)('git', ['init','-q'], { cwd: stage, windowsHide: true })
  const box = await openWorkspace(join(work, 'validation'), crypto.randomUUID(), stage, undefined,
    source && { original:source, changes:[] })
  try {
    await validate(box, gateway)
    const list = await box.command('find dist -type f -print0')
    if (list.code) throw Error('未找到构建结果')
    const files = list.text.split('\0').filter(Boolean)
    for (const name of ['index.html','app.js','app.css','favicon.svg']) if (!files.includes('dist/' + name)) throw Error('构建缺少 ' + name)
    const dist = join(work, 'dist')
    await mkdir(dist)
    for (const file of files) {
      if (!/^dist\/[\w-][\w.-]*\.(?:js|css|html|svg|webp|png|gif|jpe?g|woff2?)$/i.test(file)) throw Error('不支持的构建文件：' + file)
      await writeFile(join(work, file), await box.readFile(file), { flag: 'wx' })
    }
  } finally { await box.close() }
}
