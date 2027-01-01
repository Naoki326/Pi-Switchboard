import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import test, { type TestContext } from 'node:test'
import { openPiIsolation } from '../src/pi-isolate.ts'
import { pinMethodPackage } from '../src/method-package.ts'

const darwin = { skip: process.platform !== 'darwin' && '需要 macOS 原生沙盒', timeout: 12000 }

function fixture(t: TestContext) {
  const store = realpathSync(mkdtempSync(join(tmpdir(), 'sb methods-')))
  t.after(() => {
    for (const item of readdirSync(store, { recursive: true, withFileTypes: true })) {
      if (item.isDirectory()) chmodSync(join(item.parentPath, item.name), 0o700)
    }
    rmSync(store, { recursive: true, force: true })
  })
  const root = join(store, 'revision')
  const entry = 'tools/check/SKILL.md'
  mkdirSync(join(root, 'tools/check/playbooks'), { recursive: true })
  mkdirSync(join(root, 'tools/other'))
  writeFileSync(join(root, entry), '---\nname: check\ndescription: 检查\ndisable-model-invocation: true\n---\n按原表核对。\n')
  writeFileSync(join(root, 'tools/other/SKILL.md'), '---\nname: other\ndescription: 参考\n---\n相邻资料。\n')
  writeFileSync(join(root, 'tools/check/worker.md'), '先读手册。')
  writeFileSync(join(root, 'tools/check/playbooks/compare.md'), '原始顺序')
  writeFileSync(join(store, 'private'), '本次未选')
  return { store: join(store, 'pins'), source: { kind: 'directory' as const, source: 'test', version: '1', root, entry } }
}

test('只发现选定入口，标准 RPC 显式命令展开到箱内原层级，交回工作者绝对路径', darwin, async t => {
  const { store, source } = fixture(t)
  const methodPackage = pinMethodPackage(store, source)
  const box = await openPiIsolation(t.signal, { kind: 'execution', methodPackage })
  t.after(() => box.close())
  const lines = createInterface({ input: box.output, signal: t.signal })
  const frames = createInterface({ input: box.bridge, signal: t.signal })
  box.bridge.write(JSON.stringify({ type: 'configure', systemPrompt: '只读', tools: [], model: {
    input: ['text'], contextWindow: 128000, maxTokens: 8192, reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  } }) + '\n')
  box.input.write('{"type":"get_commands"}\n')
  for await (const line of lines) {
    const response = JSON.parse(line)
    if (response.command !== 'get_commands') continue
    const skills = response.data.commands.filter((c: { source: string }) => c.source === 'skill')
    assert.deepEqual(skills.map((c: { name: string }) => c.name), ['skill:check'])
    assert.ok(box.method && isAbsolute(box.method.root))
    assert.notEqual(box.method.root, methodPackage.root)
    assert.equal(box.method.entry, join(box.method.root, methodPackage.entry))
    assert.equal(box.method.worker, join(dirname(box.method.entry), 'worker.md'))
    box.input.write('{"type":"prompt","message":"/skill:check 今日订单"}\n')
    for await (const frame of frames) {
      const { type, context } = JSON.parse(frame)
      assert.equal(type, 'model')
      const text = context.messages.at(-1).content[0].text
      assert.ok(text.includes(`<skill name="check" location="${box.method.entry}">`), text)
      assert.match(text, /按原表核对。\n<\/skill>\n\n今日订单$/)
      assert.ok(!frame.includes(methodPackage.root))
      await box.close()
      assert.ok(!existsSync(box.method.root))
      return
    }
    assert.fail('未收到 Pi 展开后的输入')
  }
  assert.fail('未收到原生发现列表')
})
