import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { calls, launch, prepare, waitRun } from './fixture.ts'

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
    writeFileSync(${JSON.stringify(marker)}, 'loaded')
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
  assert.ok(existsSync(marker))
  assert.deepEqual(calls(dir), [])
  async function run(goal: string) {
    const task = await request('/tasks', { goal })
    const run = await request(`/tasks/${task.id}/runs`, { agentId, requestId: crypto.randomUUID() })
    return (await waitRun(app, run.id, r => r.status === 'succeeded')).output
  }
  assert.match(await run('检查脚本工具'), /undefined.*undefined.*undefined.*扩展执行成功/s)
  await save({ action: 'edit', name: ext.name, enabled: false })
  assert.equal(await run('检查工具名单'), 'ask_human,codemode,load_skill,mcp_call,mcp_list,post_board,read_board')
  await save({ section: 'tools', name: 'codemode', enabled: false })
  await save({ section: 'settings', settings: { ...view.settings, instructions: '不改变其他配置' } })
  assert.equal(await run('检查脚本工具'), '没有脚本工具')
  await save({ action: 'remove', name: ext.name })
  assert.deepEqual(view.extensions, [])
  assert.match(readFileSync(file, 'utf8'), /个人版本/)
})

test('按需发现 MCP 只列工具，Codemode 嵌套调用仍需审批，拒绝不执行', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const { request, dir } = app
  writeFileSync(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { fixture: {
    command: process.execPath, args: [join(process.cwd(), 'test/mcp-fixture.mjs')], readOnly: ['lookup'],
  } } }))
  const { revision } = await request(path)
  const result = await request(path + '/discover', { section: 'mcp', revision, name: 'fixture' })
  assert.deepEqual(result.tools, [{ name: 'lookup', approval: false }, { name: 'publish', approval: true }])
  assert.deepEqual(calls(dir), [])
  const task = await request('/tasks', { goal: '脚本外部操作' })
  const run = await request(`/tasks/${task.id}/runs`, { agentId, requestId: 'script' })
  const deadline = Date.now() + 15000
  let approval
  while (!approval && Date.now() < deadline) {
    approval = (await request('/desk')).approvals?.[0]
    if (!approval) await setTimeout(50)
  }
  assert.equal(approval?.tool, 'publish')
  await request(`/approvals/${approval.id}`, { approved: false })
  assert.match((await waitRun(app, run.id, r => r.status === 'succeeded')).output, /拒绝/)
  assert.ok(!existsSync(join(dir, 'calls.jsonl')))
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
  assert.equal((await waitRun(app, run.id, r => r.status === 'succeeded')).output, 'ask_human,codemode,edit,grep,ls,mcp_call,mcp_list,post_board,read_board')
})
