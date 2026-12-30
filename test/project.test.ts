import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'switchboard-project-')))
const cwd = join(dir, 'project')
const outside = join(dir, 'project-other')
const agentDir = join(dir, 'agent')
const previous = process.env
process.env = {
  NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT,
  SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: dir, TMP: dir,
  HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, PI_CODING_AGENT_DIR: agentDir,
}
after(async () => {
  process.env = previous
  await rm(dir, { recursive: true, force: true })
  assert.equal(existsSync(dir), false)
})

const { browse, projectRoot } = await import('../src/project.ts')
mkdirSync(join(cwd, 'src'), { recursive: true })
mkdirSync(outside)
writeFileSync(join(cwd, 'src', 'a.txt'), 'abc\r\na.c 中文\r\nlast\r\n')
writeFileSync(join(outside, 'secret.txt'), 'a.c secret')
symlinkSync(cwd, join(dir, 'alias'), 'junction')

test('浏览只列出绝对子目录，项目以真实目录复用', () => {
  assert.equal(browse('').path, projectRoot(process.cwd()))
  assert.deepEqual(browse(dir), { path: dir, parent: join(dir, '..'), folders: [cwd, outside] })
  assert.deepEqual(browse(join(dir, 'alias')), { path: cwd, parent: dir, folders: [join(cwd, 'src')] })
  assert.deepEqual(browse(join(cwd, 'src')).folders, [])
  assert.equal(projectRoot(join(dir, 'alias')), cwd)
  assert.throws(() => projectRoot('project'), /绝对路径/)
  assert.throws(() => projectRoot(join(dir, 'missing')), /目录/)
  assert.throws(() => projectRoot(join(cwd, 'src', 'a.txt')), /目录/)
})

test('SDK 在独立副本读写、搜索和执行命令，工具不能访问副本以外的文件', { skip: process.platform !== 'win32' }, async t => {
  const { openWorkspace } = await import('../src/development.ts')
  const { developmentTools } = await import('../src/pi.ts')
  const store = join(dir, 'store')
  mkdirSync(store)
  writeFileSync(join(cwd, '.gitignore'), 'excluded.txt\n')
  writeFileSync(join(cwd, 'excluded.txt'), 'hidden')
  writeFileSync(join(cwd, 'long.txt'), 'x'.repeat(100_000))
  await assert.rejects(openWorkspace(store, crypto.randomUUID(), store), /数据目录/)
  const workspace = await openWorkspace(store, crypto.randomUUID(), cwd)
  t.after(() => workspace.close())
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
    noPromptTemplates: true, noThemes: true, systemPrompt: '在副本工作。',
  })
  await resourceLoader.reload()
  const { session } = await createAgentSession({
    cwd, agentDir, modelRuntime, model: faux.getModel(), settingsManager, resourceLoader,
    sessionManager: SessionManager.inMemory(cwd), noTools: 'builtin', customTools: developmentTools(cwd, workspace),
  })
  t.after(() => session.dispose())
  assert.deepEqual(session.getActiveToolNames().sort(), ['bash', 'edit', 'grep', 'ls', 'read', 'write'])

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
  assert.equal((await call('ls', { path: 'src' })).trim(), 'a.txt')
  assert.match(await call('read', { path, offset: 2, limit: 1 }), /^a\.c 中文\r?\n/)
  assert.match(await call('grep', { path: '.', pattern }), /src\/a.txt:2:a\.c 中文/)
  await call('read', { path: 'excluded.txt' }, true)
  symlinkSync(outside, join(cwd, 'external'), 'junction')
  for (const folder of [outside, join('..', 'project-other'), 'external']) {
    const file = join(folder, 'secret.txt')
    await call('ls', { path: folder }, true)
    await call('read', { path: file }, true)
    await call('grep', { path: folder, pattern }, true)
  }
  await call('write', { path: 'src/new.txt', content: 'local' })
  assert.match(await call('bash', { command: 'cat src/new.txt' }), /local/)
  assert.equal(existsSync(join(cwd, 'src/new.txt')), false)
  const output = await call('read', { path: 'long.txt' })
  assert.ok(output.length < 100_000)
})
