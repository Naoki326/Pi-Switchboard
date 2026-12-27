import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'switchboard-project-')))
const cwd = join(dir, 'project')
const outside = join(dir, 'project-other')
const agentDir = join(dir, 'agent')
const previous = { cwd: process.cwd(), env: process.env }
process.env = {
  NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT,
  SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: dir, TMP: dir,
  HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, PI_CODING_AGENT_DIR: agentDir,
}
process.chdir(dir)
after(() => {
  process.chdir(previous.cwd)
  process.env = previous.env
  rmSync(dir, { recursive: true })
  assert.equal(existsSync(dir), false)
})

const { browse, projectRoot, projectTools } = await import('../src/project.ts')
mkdirSync(join(cwd, 'src'), { recursive: true })
mkdirSync(outside)
writeFileSync(join(cwd, 'src', 'a.txt'), 'abc\r\na.c 中文\r\nlast\r\n')
writeFileSync(join(outside, 'secret.txt'), 'a.c secret')
symlinkSync(cwd, join(dir, 'alias'), 'junction')

test('浏览只列出绝对子目录，项目以真实目录复用', () => {
  assert.deepEqual(browse(''), { path: dir, parent: join(dir, '..'), folders: [cwd, outside] })
  assert.deepEqual(browse(join(dir, 'alias')), { path: cwd, parent: dir, folders: [join(cwd, 'src')] })
  assert.deepEqual(browse(join(cwd, 'src')).folders, [])
  assert.equal(projectRoot(join(dir, 'alias')), cwd)
  assert.throws(() => projectRoot('project'), /绝对路径/)
  assert.throws(() => projectRoot(join(dir, 'missing')), /目录/)
  assert.throws(() => projectRoot(join(cwd, 'src', 'a.txt')), /目录/)
})

test('SDK 仅提供项目内只读工具，tool_execution_end 保留文本结果', async t => {
  const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import('@earendil-works/pi-ai')
  const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
    await import('@earendil-works/pi-coding-agent')
  const modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false })
  t.after(() => modelRuntime.dispose())
  const faux = fauxProvider({ provider: 'project-test' })
  modelRuntime.registerNativeProvider(faux.provider)
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } })
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noContextFiles: true,
    noPromptTemplates: true, noThemes: true, systemPrompt: '只读调查。',
  })
  await resourceLoader.reload()
  const { session } = await createAgentSession({
    cwd, agentDir, modelRuntime, model: faux.getModel(), settingsManager, resourceLoader,
    sessionManager: SessionManager.inMemory(cwd), noTools: 'builtin', customTools: projectTools(cwd),
  })
  t.after(() => session.dispose())
  assert.deepEqual(session.getActiveToolNames().sort(), ['grep', 'ls', 'read'])

  async function call(name: string, args: Parameters<typeof fauxToolCall>[1], isError = false) {
    const tool = fauxToolCall(name, args)
    faux.setResponses([fauxAssistantMessage(tool, { stopReason: 'toolUse' }), fauxAssistantMessage('完成')])
    const events: { isError: boolean; content: { type: string; text: string }[] }[] = []
    const unsubscribe = session.subscribe(event => {
      if (event.type === 'tool_execution_end' && event.toolCallId === tool.id) {
        events.push({ isError: event.isError, content: event.result.content })
      }
    })
    try { await session.prompt(name) } finally { unsubscribe() }
    assert.equal(events.length, 1)
    const [event] = events
    assert.equal(event.content[0].type, 'text')
    assert.equal(event.isError, isError, event.content[0].text)
    return event.content[0].text
  }

  const path = join('src', 'a.txt')
  const pattern = 'a.c'
  assert.equal(await call('ls', { path: 'src' }), 'a.txt')
  assert.equal(await call('read', { path, offset: 2, limit: 1 }), 'a.c 中文')
  assert.equal(await call('read', { path, offset: 2 }), 'a.c 中文\nlast')
  assert.equal(await call('grep', { path, pattern }), `${path}:2:a.c 中文`)
  symlinkSync(outside, join(cwd, 'external'), 'junction')
  symlinkSync(cwd, join(cwd, 'loop'), 'junction')
  assert.equal(await call('grep', { path: '.', pattern }), `${path}:2:a.c 中文`)
  for (const folder of [outside, join('..', 'project-other'), 'external']) {
    const file = join(folder, 'secret.txt')
    assert.match(await call('ls', { path: folder }, true), /项目/)
    assert.match(await call('read', { path: file }, true), /项目/)
    assert.match(await call('grep', { path: folder, pattern }, true), /项目/)
  }
  writeFileSync(join(cwd, 'binary'), 'a.c secret\n\0')
  await call('read', { path: 'binary' }, true)
  truncateSync(join(cwd, 'binary'), 34 * 1024 * 1024)
  assert.equal(await call('grep', { path: '.', pattern }), `${path}:2:a.c 中文`)
  writeFileSync(join(cwd, 'long.txt'), 'x'.repeat(100_000))
  const output = await call('read', { path: 'long.txt' })
  assert.match(output, /截断/)
  assert.ok(output.length < 100_000)
})
