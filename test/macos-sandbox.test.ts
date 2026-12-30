import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { macosSandbox } from '../src/macos-sandbox.ts'

const skip = process.platform !== 'darwin' && '需要 macOS 原生沙盒'

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sb mac-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const work = join(root, 'run')
  const tools = join(root, 'tools')
  mkdirSync(work)
  mkdirSync(tools)
  return { root, work, tools }
}

test('文件工具和原生命令交替编辑副本，原项目工作树与 Git 暂存区未变', { skip }, async t => {
  const { root, work, tools } = fixture(t)
  const project = join(root, 'project')
  mkdirSync(project)
  const git = (...args: string[]) => execFileSync('/usr/bin/git', args, {
    cwd: project, timeout: 5000, env: { HOME: root, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1' },
  })
  git('init', '-q')
  const source = join(project, 'message.txt')
  writeFileSync(source, 'staged')
  git('add', 'message.txt')
  const index = join(project, '.git/index')
  const before = readFileSync(index)
  writeFileSync(source, 'local')
  copyFileSync(source, join(work, 'message.txt'))

  const box = await macosSandbox(work, tools)
  assert.equal(await box.read('message.txt'), 'local')
  await box.write('message.txt', '工具')
  assert.deepEqual(await box.command('cat message.txt && printf +shell >> message.txt'), { code: 0, text: '工具' })
  assert.equal(await box.read('message.txt'), '工具+shell')
  assert.equal(readFileSync(source, 'utf8'), 'local')
  assert.deepEqual(readFileSync(index), before)
})

test('命令、子进程与文件工具不能越界，子进程可运行只读工具且拿不到宿主凭据', { skip }, async t => {
  const { root, work, tools } = fixture(t)
  const key = 'SB_TEST_HOST_CREDENTIAL'
  const previous = process.env[key]
  process.env[key] = 'host-only'
  t.after(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  })
  const tool = join(tools, 'check-env')
  const script = '#!/bin/bash\nprintf "%s" "${SB_TEST_HOST_CREDENTIAL-absent}"\n'
  writeFileSync(tool, script, { mode: 0o755 })
  const box = await macosSandbox(work, tools)
  const denied = async (command: string) => {
    const { code, text } = await box.command(command)
    assert.notEqual(code, 0, command)
    assert.match(text, /Operation not permitted|Permission denied/)
  }
  for (const area of ['project', 'run-peer', 'history.git', 'host-private']) {
    mkdirSync(join(root, area))
    const path = join(root, area, 'marker')
    writeFileSync(path, `private:${area}`)
    symlinkSync(path, join(work, area))
    await denied(`cat ../${area}/marker`)
    await denied(`printf changed > ../${area}/marker`)
    await denied(`/bin/bash -c 'cat ${area}'`)
    await denied(`/bin/bash -c 'printf changed > ${area}'`)
    await assert.rejects(box.read(area), /Operation not permitted|Permission denied/)
    await assert.rejects(box.write(area, 'changed'), /Operation not permitted|Permission denied/)
    assert.equal(readFileSync(path, 'utf8'), `private:${area}`)
  }
  assert.deepEqual(await box.command('check-env'), { code: 0, text: 'absent' })
  await denied('printf changed > ../tools/check-env')
  assert.equal(readFileSync(tool, 'utf8'), script)
})

test('初始化发现共享工具实际落在可写副本内时说明原因，预定命令不运行', { skip }, async t => {
  const { root, work } = fixture(t)
  const alias = join(root, 'shared')
  mkdirSync(join(work, 'bin'))
  symlinkSync(join(work, 'bin'), alias)
  await assert.rejects(async () => {
    const box = await macosSandbox(work, alias)
    await box.command('printf executed > ran')
  }, /沙盒初始化失败.*共享工具.*重叠/)
  assert.equal(existsSync(join(work, 'ran')), false)
})

test('可写副本根被替换成原项目链接时不能将原项目设为可写', { skip }, async t => {
  const { root, work, tools } = fixture(t)
  const source = join(root, 'project')
  mkdirSync(source)
  rmSync(work, { recursive: true })
  symlinkSync(source, work)
  await assert.rejects(async () => {
    const box = await macosSandbox(work, tools)
    await box.command('printf executed > ran')
  }, /沙盒初始化失败.*链接/)
  assert.equal(existsSync(join(source, 'ran')), false)
})

test('沙盒启动时无法进入工作目录，保留系统原因且不在宿主重试', { skip }, async t => {
  const { root, work, tools } = fixture(t)
  const invalid = join(root, 'not-a-directory')
  writeFileSync(invalid, 'not a directory')
  const marker = join(work, 'fallback')
  await assert.rejects(async () => {
    const box = await macosSandbox(invalid, tools)
    await box.command(`printf executed > '${marker.replaceAll("'", "'\\''")}'`)
  }, /沙盒初始化失败.*ENOTDIR/)
  assert.equal(existsSync(marker), false)
})
