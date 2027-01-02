import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { calls, launch, prepare, waitRun } from './fixture.ts'
import type { LocalExtension } from '../src/extensions.ts'

const path = '/capabilities'

test('本机技能和扩展显式扫描，安装不执行，启用后 Pi 脚本能调用扩展，停用不影响原件', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const { request, dir } = app
  const pi = join(dir, 'pi-config')
  const marker = join(dir, 'loaded')
  const file = join(pi, 'extensions', 'demo.ts')
  const code = `import { writeFileSync } from 'node:fs'
  export default function (pi) {
    try { writeFileSync(${JSON.stringify(marker)}, 'loaded') }
    catch (error) { if (error.code !== '${process.platform === 'win32' ? 'ERR_ACCESS_DENIED' : process.platform === 'darwin' ? 'EPERM' : 'ENOENT'}') throw error }
    pi.registerTool({name:'demo', label:'demo', description:'测试工具', parameters:{type:'object',properties:{}},
      execute: async () => ({content:[{type:'text',text:'扩展执行成功'}],details:{}})})
  }`
  mkdirSync(join(pi, 'extensions'))
  writeFileSync(file, code)
  mkdirSync(join(pi, 'skills', 'verify'), { recursive: true })
  const markdown = '---\nname: verify\ndescription: 查验\nmetadata:\n  version: 1.2.0\n---\n按步骤查验'
  writeFileSync(join(pi, 'skills', 'verify', 'SKILL.md'), markdown)
  let view = await request(path)
  assert.deepEqual(view.extensions, [])
  assert.deepEqual(view.skills, [])
  const section = 'extensions'
  const [ext] = await request(path + '/local', { section })
  assert.equal(ext.name, 'demo.ts')
  assert.ok(!JSON.stringify(ext).includes('writeFileSync'))
  const [skill] = await request(path + '/local', { section: 'skills' })
  assert.equal(skill.name, 'verify')
  assert.equal((await request(path + '/local', { section: 'skills', name: skill.name, index: 0 })).markdown, markdown)
  const save = async (change: object) => { view = await request(path, { section, revision: view.revision, ...change }) }
  await assert.rejects(save({ ...ext, name: '../demo.ts', action: 'install' }), /未找到/)
  await save({ ...ext, action: 'install', enabled: true })
  assert.equal(view.extensions[0].enabled, false)
  const discover = () => request(path + '/discover', { section, name: ext.name, revision: view.revision })
  await assert.rejects(discover(), /启用/)
  await save({ action: 'edit', name: ext.name, enabled: true })
  await save({ section: 'skills', action: 'add', enabled: true, markdown, source: '本机 Pi' })
  assert.equal(view.skills[0].version, '版本 1.2.0')
  assert.ok(!existsSync(marker))
  writeFileSync(file, 'throw Error("不得自动加载个人版本")')
  assert.deepEqual((await discover()).tools.map((t: {name: string}) => t.name), ['demo'])
  assert.ok(!existsSync(marker))
  assert.deepEqual(calls(dir), [])
  async function run(goal: string) {
    const task = await request('/tasks', { goal })
    const run = await request(`/tasks/${task.id}/runs`, { agentId, requestId: crypto.randomUUID() })
    return (await waitRun(app, run.id, r => r.status === 'succeeded')).output
  }
  assert.match(await run('检查脚本工具'), /undefined.*undefined.*undefined.*扩展执行成功/s)
  assert.ok(!existsSync(marker))
  await save({ action: 'edit', name: ext.name, enabled: false })
  assert.equal(await run('检查工具名单'), 'artifact_help,ask_human,codemode,load_skill,mcp_call,mcp_list,post_board,prepare_artifact,read_board,submit_delivery')
  await save({ section: 'tools', name: 'codemode', enabled: false })
  await save({ section: 'settings', settings: { ...view.settings, instructions: '不改变其他配置' } })
  assert.equal(await run('检查脚本工具'), '没有脚本工具')
  await save({ action: 'remove', name: ext.name })
  assert.deepEqual(view.extensions, [])
  assert.match(readFileSync(file, 'utf8'), /个人版本/)
})

test('按 Pi 配置发现多入口包，启用后隔离加载同包依赖，更新后重扫重装，Fast 只由内置入口接管', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const { request, dir } = app
  const pi = join(dir, 'pi-config')
  const name = '@fixture/pi-demo'
  const fast = '@calesennett/pi-codex-fast'
  const root = join(pi, 'npm', 'node_modules', name)
  const marker = join(dir, 'loaded-package')
  const unwanted = join(dir, 'unexpected-load')
  const trap = `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(unwanted)}, 'loaded'); export default () => {}`
  const settings = JSON.stringify({ packages: [
    { source: `npm:${name}@1.0.0`, extensions: ['!ignored.ts'] }, `npm:${fast}`, './private-location',
  ], extensions: ['./custom-directory'], apiKey: 'private-value' })
  writeFileSync(join(pi, 'settings.json'), settings)
  const manifest = JSON.stringify({ name, version: '1.0.0', pi: { extensions: ['./main.ts', './commands.ts', './ignored.ts'] } })
  mkdirSync(join(root, 'node_modules', 'fixture-dependency'), { recursive: true })
  writeFileSync(join(root, 'package.json'), manifest)
  const dependency = join(root, 'node_modules', 'fixture-dependency', 'index.js')
  const helper = join(root, 'helper.ts')
  writeFileSync(dependency, `module.exports = '来自包依赖'`)
  writeFileSync(helper, `import text from 'fixture-dependency'; export const result = text + '和相邻模块'`)
  writeFileSync(join(root, 'settings.json'), 'private')
  writeFileSync(join(root, 'node_modules', 'fixture-dependency', 'unrelated.js'), trap)
  writeFileSync(join(root, 'main.ts'), `import { openSync, readdirSync, writeFileSync } from 'node:fs'
    import { dirname, join } from 'node:path'
    import { fileURLToPath } from 'node:url'
    import { result } from './helper.ts'
    const dir = dirname(fileURLToPath(import.meta.url))
    const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => f.name).sort()
    if (files.join() !== 'commands.ts,helper.ts,index.js,main.ts') throw Error('包快照包含未选择文件')
    for (const file of ['helper.ts', 'node_modules/fixture-dependency/index.js']) {
      try { openSync(join(dir, file), 'r+'); throw Error('不应能改写依赖') }
      catch (error) { if (error.code !== 'ERR_ACCESS_DENIED' && error.code !== 'EPERM' && error.code !== 'EACCES' && error.code !== 'EROFS') throw error }
    }
    try { writeFileSync(${JSON.stringify(marker)}, result); throw Error('不应能写宿主') }
    catch (error) { if (error.code !== '${process.platform === 'win32' ? 'ERR_ACCESS_DENIED' : process.platform === 'darwin' ? 'EPERM' : 'ENOENT'}') throw error }
    export default pi => {
      pi.registerTool({name:'demo', label:'demo', description:'包工具：' + result, parameters:{type:'object',properties:{}},
        execute: async () => ({content:[{type:'text',text:result}],details:{}})})
      pi.on('session_start', () => {})
    }`)
  const commands = `export default pi => {
    pi.registerCommand('hello', {description:'问好', handler: async () => {}})
    pi.registerFlag('greet', {type:'string', description:'问候语', default:'private-value'})
    pi.on('session_start', () => {})
  }`
  writeFileSync(join(root, 'commands.ts'), commands)
  writeFileSync(join(root, 'ignored.ts'), trap)
  for (const [folder, name] of [[join(pi, 'npm', 'node_modules', fast), fast], [join(pi, 'private-location'), 'local-demo'],
    [join(pi, 'custom-directory'), 'explicit-demo']]) {
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'package.json'), JSON.stringify({ name, version: '2.0.0', pi: { extensions: ['./index.ts'] } }))
    writeFileSync(join(folder, 'index.ts'), trap)
  }
  mkdirSync(join(pi, 'extensions', 'auto-demo'), { recursive: true })
  writeFileSync(join(pi, 'extensions', 'auto-demo', 'index.ts'), trap)
  const section = 'extensions'
  let view = await request(path)
  const save = async (change: object) => { view = await request(path, { section, revision: view.revision, ...change }) }
  const scan = (): Promise<LocalExtension[]> => request(path + '/local', { section })
  const discover = () => request(path + '/discover', { section, name, revision: view.revision })
  const list = await scan()
  assert.deepEqual(list.map(e => e.name).sort(), [name, fast, 'local-demo', 'explicit-demo', 'auto-demo'].sort())
  assert.doesNotMatch(JSON.stringify(list), /pi-config|private-location|custom-directory|private-value/)
  const pkg = list.find(e => e.name === name)
  const managed = list.find(e => e.name === fast)
  assert.ok(pkg && managed)
  assert.equal(pkg.source, 'Pi 包')
  assert.equal(pkg.version, '1.0.0')
  assert.equal(managed.managed, true)
  await assert.rejects(save({ action: 'install', ...managed, managed: false }), /内置/)
  await save({ action: 'install', ...pkg, enabled: true, version: '伪造', paths: ['private-value'] })
  assert.deepEqual(view.extensions, [{ ...pkg, enabled: false }])
  await assert.rejects(discover(), /启用/)
  await save({ action: 'edit', name, enabled: true })
  assert.ok(!existsSync(marker))
  assert.deepEqual(await discover(), {
    tools: [{ name: 'demo', description: '包工具：来自包依赖和相邻模块', exposure: 'direct' }], events: ['session_start'],
    commands: [{ name: 'hello', description: '问好' }], flags: [{ name: 'greet', description: '问候语' }],
  })
  assert.ok(!existsSync(marker))
  assert.deepEqual(calls(dir), [])
  for (const source of [helper, dependency]) {
    const original = readFileSync(source)
    writeFileSync(source, 'throw Error("changed")')
    await assert.rejects(discover(), /pi-demo.*重新扫描/)
    await assert.rejects(save({ action: 'install', ...pkg }), /重新扫描/)
    writeFileSync(source, original)
  }
  writeFileSync(join(root, 'package.json'), manifest + '\n')
  await assert.rejects(discover(), /pi-demo.*重新扫描/)
  await assert.rejects(save({ action: 'install', ...pkg }), /重新扫描/)
  writeFileSync(join(root, 'package.json'), manifest)
  writeFileSync(join(root, 'commands.ts'), commands.replace('hello', 'welcome'))
  await assert.rejects(discover(), /pi-demo.*重新扫描/)
  const updated = (await scan()).find(e => e.name === name)
  assert.ok(updated)
  await save({ action: 'install', ...updated })
  assert.equal(view.extensions[0].enabled, false)
  await save({ action: 'edit', name, enabled: true })
  assert.equal((await discover()).commands[0].name, 'welcome')
  async function run(goal: string) {
    const task = await request('/tasks', { goal })
    const run = await request(`/tasks/${task.id}/runs`, { agentId, requestId: crypto.randomUUID() })
    return (await waitRun(app, run.id, r => r.status === 'succeeded')).output
  }
  assert.match(await run('检查脚本工具'), /来自包依赖和相邻模块/)
  const requests = readFileSync(join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const results = requests.filter(row => row.messages.at(-1).role === 'tool')
  assert.deepEqual(results.map(row => row.messages.at(-2).tool_calls[0].function.name), ['codemode'])
  assert.match(JSON.stringify(results[0].messages.at(-1).content), /来自包依赖和相邻模块/)
  await save({ action: 'edit', name, enabled: false })
  assert.ok(!(await run('检查工具名单')).split(',').includes('demo'))
  await save({ action: 'remove', name })
  assert.deepEqual(view.extensions, [])
  assert.ok(!existsSync(marker))
  assert.equal(readFileSync(join(root, 'package.json'), 'utf8'), manifest)
  assert.equal(readFileSync(join(pi, 'settings.json'), 'utf8'), settings)
  assert.ok(!existsSync(unwanted))
})

test('多入口包不接受越界入口或指向包外的依赖链接', async t => {
  const app = await launch()
  t.after(app.close)
  const pi = join(app.dir, 'pi-config')
  const name = '@fixture/pi-demo'
  const root = join(pi, 'npm', 'node_modules', name)
  mkdirSync(root, { recursive: true })
  writeFileSync(join(pi, 'settings.json'), JSON.stringify({ packages: [`npm:${name}@1.0.0`] }))
  const manifest = (entry: string) => writeFileSync(join(root, 'package.json'), JSON.stringify({
    name, version: '1.0.0', pi: { extensions: [entry, './commands.ts'] },
  }))
  const outside = join(root, '..', 'outside.ts')
  writeFileSync(outside, 'export default () => {}')
  writeFileSync(join(root, 'commands.ts'), 'export default () => {}')
  const blocked = () => assert.rejects(app.request(path + '/local', { section: 'extensions' }), (error: Error) => {
    assert.match(error.message, /pi-demo.*重新扫描/)
    assert.doesNotMatch(error.message, /outside|pi-config/)
    return true
  })
  manifest('../outside.ts')
  await blocked()
  manifest('./main.ts')
  writeFileSync(join(root, 'main.ts'), `import './helper.ts'; export default () => {}`)
  symlinkSync(outside, join(root, 'helper.ts'))
  await blocked()
  rmSync(join(root, 'helper.ts'))
  writeFileSync(join(root, 'helper.ts'), `import 'dep'`)
  const missing = async () => {
    const section = 'extensions'
    const [item] = await app.request(path + '/local', { section })
    const { revision } = await app.request(path)
    const installed = await app.request(path, { section, revision, ...item, action: 'install' })
    const enabled = await app.request(path, { section, revision: installed.revision, name, action: 'edit', enabled: true })
    await assert.rejects(app.request(path + '/discover', { section, revision: enabled.revision, name }), /pi-demo.*找不到依赖模块/)
  }
  const hoisted = join(pi, 'npm/node_modules/dep')
  mkdirSync(hoisted)
  writeFileSync(join(hoisted, 'index.js'), 'module.exports = 1')
  await missing()
  const nested = join(root, 'node_modules/dep')
  mkdirSync(nested, { recursive: true })
  writeFileSync(join(nested, 'index.js'), 'module.exports = 1')
  writeFileSync(join(nested, 'package.json'), JSON.stringify({ main: './different.js' }))
  await missing()
  rmSync(join(root, 'node_modules'), { recursive: true })
  mkdirSync(join(pi, 'dep'))
  writeFileSync(join(pi, 'dep/index.js'), 'module.exports = 1')
  symlinkSync(pi, join(root, 'node_modules'))
  await blocked()
  assert.deepEqual(calls(app.dir), [])
})

test('本地目录扩展按入口检查工具重名，加载报错指出插件和原因，不回传私有路径或凭据', async t => {
  const app = await launch()
  t.after(app.close)
  const { request, dir } = app
  const pi = join(dir, 'pi-config')
  const root = join(pi, 'private-folder')
  const section = 'extensions'
  const name = 'local-tools'
  mkdirSync(root)
  writeFileSync(join(pi, 'settings.json'), JSON.stringify({ packages: ['./private-folder'] }))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name, pi: { extensions: ['a.ts', 'b.ts'] } }))
  const tool = (name: string) => `export default pi => pi.registerTool({name:'${name}', parameters:{type:'object',properties:{}}})`
  writeFileSync(join(root, 'a.ts'), tool('hello'))
  let view = await request(path)
  for (const [code, reason] of [
    [tool('write'), /local-tools.*write.*重名/],
    [tool('check_artifact_view'), /local-tools.*check_artifact_view.*重名/],
    [tool('prepare_artifact'), /local-tools.*prepare_artifact.*重名/],
    [tool('artifact_help'), /local-tools.*artifact_help.*重名/],
    [tool('hello'), /local-tools.*hello.*重名/],
    ['import "./private-value.ts"; export default () => {}', /local-tools.*依赖/],
    ['throw Error("token=private-value"); export default () => {}', /local-tools.*初始化/],
  ] as const) {
    writeFileSync(join(root, 'b.ts'), code)
    const [item] = await request(path + '/local', { section })
    view = await request(path, { section, revision: view.revision, ...item, action: 'install' })
    view = await request(path, { section, revision: view.revision, name, action: 'edit', enabled: true })
    await assert.rejects(request(path + '/discover', { section, revision: view.revision, name }), (error: Error) => {
      assert.match(error.message, reason)
      assert.doesNotMatch(error.message, /private-folder|private-value|pi-config/)
      return true
    })
  }
  assert.deepEqual(calls(dir), [])
})

test('按需发现 MCP 只列工具，Codemode 嵌套调用仍需审批，拒绝不执行', { timeout: 45000 }, async t => {
  const { mcpHttp } = await import('./mcp-http.ts')
  const { messages } = await import('./fixture.ts')
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const { request, dir } = app
  const service = await mcpHttp(t, dir, { mode: '查到记录' })
  const { revision } = await request(path)
  const result = await request(path + '/discover', { section: 'mcp', revision, name: 'fixture' })
  assert.deepEqual(result.tools, [{ name: 'lookup', approval: false }, { name: 'publish', approval: true }])
  assert.deepEqual(calls(dir), [])
  assert.deepEqual(service.calls(), [])

  for (const approved of [false, true]) {
    const task = await request('/tasks', { goal: '脚本外部操作' })
    const run = await request(`/tasks/${task.id}/runs`, { agentId, requestId: approved ? 'control' : 'script' })
    const deadline = Date.now() + 15000
    let approval
    while (!approval && Date.now() < deadline) {
      approval = (await request('/desk')).approvals?.[0]
      if (!approval) await setTimeout(50)
    }
    const input = { server: 'fixture', tool: 'publish', args: {} }
    assert.partialDeepStrictEqual(approval, input)
    assert.deepEqual(service.calls(), [])
    await request(`/approvals/${approval.id}`, { approved })
    const done = await waitRun(app, run.id, r => r.status === 'succeeded')
    assert.match(done.output, approved ? /已模拟发布/ : /拒绝/)
    assert.ok(done.sessionId)
    const script = messages(dir, done.sessionId).find(m => m.role === 'toolResult' && m.toolName === 'codemode')
    assert.equal(script?.nestedCalls?.complete, true)
    assert.equal(script.nestedCalls.calls.length, 1)
    const [nested] = script.nestedCalls.calls
    assert.equal(nested.name, 'mcp_call')
    assert.deepEqual(nested.arguments, input)
    assert.equal(nested.status, approved ? 'ok' : 'error')
    if (!approved) assert.match(nested.error, /拒绝/)
    assert.deepEqual(service.calls(), approved ? [{ name: 'publish', arguments: {} }] : [])
  }
})

test('停用项目工具不回落到 Pi 宿主实现，其他工具保持可用', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId, projectId } = await prepare(app)
  const { request } = app
  let view = await request(path)
  for (const name of ['bash', 'read', 'write']) {
    view = await request(path, { section: 'tools', revision: view.revision, name, enabled: false })
  }
  const task = await request('/tasks', { goal: '检查工具名单', projectId })
  const run = await request(`/tasks/${task.id}/runs`, { agentId, requestId: 'tools' })
  assert.equal((await waitRun(app, run.id, r => r.status === 'succeeded')).output, 'artifact_help,ask_human,codemode,edit,grep,ls,mcp_call,mcp_list,post_board,prepare_artifact,read_board,submit_delivery')
})
