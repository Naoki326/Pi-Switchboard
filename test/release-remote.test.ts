import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { publishRemote } from '../src/release-remote.ts'

const repo = 'Naoki326/Pi-Switchboard'
const project = resolve('unused project')
const ssh = `git@github.com:${repo}.git`
const https = `https://github.com/${repo}`
const base = 'a'.repeat(40), commit = 'b'.repeat(40), other = 'c'.repeat(40)
const master = 'refs/heads/master', tag = 'v1.2.3', ref = 'refs/tags/' + tag
const job = { repo, branch: 'master', commit, base, taskId: 17, pushed: false }
const issue = 42, marker = `<!-- switchboard:17:${commit} -->`
const zip = `Pi-Switchboard-${tag}-${commit}.zip`
const secret = 'ghp_NEVER_RETURN_THIS'
const failure = Error(`command failed https://${secret}@github.com`)

type Run = NonNullable<Parameters<typeof publishRemote>[3]>
type Change = Partial<Parameters<typeof publishRemote>[1]>

// All commands, including local Git and archive generation, terminate in this simulation.
function fixture() {
  const state = {
    url: ssh, pushUrl: ssh, parents: `${commit} ${base}`, tip: base, ancestor: base,
    issueAddress: `${https}/issues/${issue}`, comments: [] as string[], tagRefs: '',
    release: undefined as { draft: boolean; body: string; asset?: string } | undefined,
    fail: '', calls: [] as string[][], checkpoints: 0, cwd: '',
  }
  const run: Run = async (file, args, { cwd, env }) => {
    state.cwd = cwd
    state.calls.push([file, ...args])
    assert.notEqual(cwd, project)
    assert.equal(env.GIT_TERMINAL_PROMPT, '0')
    assert.match(env.GIT_SSH_COMMAND!, /BatchMode=yes/)
    assert.equal(env.GH_HOST, 'github.com')
    assert.equal(env.GH_PROMPT_DISABLED, '1')
    assert.ok(!args.join(' ').includes(secret))
    if (args[0] === '-C') {
      assert.equal(args[1], project)
      if (args[2] === 'rev-parse') return '/objects\n'
      assert.deepEqual(args.slice(2, 4), ['remote', 'get-url'])
      assert.deepEqual(args.slice(-2), ['--all', 'origin'])
      return (args.includes('--push') ? state.pushUrl : state.url) + '\n'
    }
    if (file === 'git') {
      assert.equal(env.GIT_CONFIG_NOSYSTEM, '1')
      assert.equal(env.GIT_CONFIG_GLOBAL, '')
      assert.equal(env.GIT_CONFIG_KEY_0, 'http.followRedirects')
      assert.equal(env.GIT_CONFIG_VALUE_0, 'false')
      assert.equal(env.GIT_NO_REPLACE_OBJECTS, '1')
      assert.equal(env.GIT_ALTERNATE_OBJECT_DIRECTORIES, '"/objects"')
      if (args[0] === 'init') {
        assert.deepEqual(args.slice(1), ['--bare', '--template=', '-q'])
        return ''
      }
      if (args[0] === 'ls-remote') {
        assert.ok(args.includes(state.url))
        return args.includes(master) ? (state.tip && `${state.tip}\t${master}\n`) : state.tagRefs
      }
      if (args[0] === 'rev-list') {
        assert.deepEqual(args.slice(1), ['--no-walk', '--parents', commit])
        return state.parents
      }
      if (args.includes('push')) {
        assert.equal(args.at(-2), state.url)
        assert.ok(args.includes('--no-follow-tags') && args.includes('--recurse-submodules=no'))
        if (state.url !== ssh) assert.match(env.GIT_CONFIG_VALUE_1!, /^Authorization: Basic /)
        if (state.fail === 'push') throw failure
        if (args.at(-1) === `${commit}:${master}`) state.tip = commit
        else if (args.at(-1) === `${commit}:${ref}`) state.tagRefs = `${commit}\t${ref}`
        else assert.fail('unexpected refspec')
        if (state.fail === 'lost push') throw failure
        return ''
      }
      if (args[0] === 'archive') {
        assert.deepEqual(args.slice(1), ['--format=zip', `--prefix=Pi-Switchboard-${tag}/`, '--output=' + zip, commit])
        return ''
      }
    }
    if (file === 'gh' && args[0] === 'auth') return secret
    if (file === 'gh' && args[0] === 'api') {
      const path = args[1]
      if (path === `repos/${repo}/compare/${commit}...${state.tip}`) return state.ancestor
      if (path === `repos/${repo}/issues/${issue}`) {
        assert.match(args.at(-1)!, /pull_request/)
        assert.match(args.at(-1)!, /html_url/)
        return state.issueAddress
      }
      if (path === `repos/${repo}/issues/${issue}/comments`) {
        if (args.includes('POST')) {
          state.comments.push(args[args.indexOf('-f') + 1])
          if (state.fail === 'lost comment') throw failure
          return ''
        }
        assert.ok(args.includes('--paginate') && args.at(-1)!.includes(marker))
        return state.comments.some(body => body.includes(marker)) ? '123' : ''
      }
      if (path === `repos/${repo}/releases`) {
        assert.ok(args.includes('--paginate') && args.at(-1)!.includes(zip))
        if (state.fail === 'list') throw failure
        return state.release ? JSON.stringify(state.release) : ''
      }
    }
    if (file === 'gh' && args[0] === 'release') {
      assert.equal(args[2], tag)
      assert.equal(args[args.indexOf('--repo') + 1], 'github.com/' + repo)
      if (args[1] === 'create') {
        assert.equal(state.release, undefined)
        assert.ok(args.includes('--verify-tag') && args.includes('--draft'))
        assert.equal(args[args.indexOf('--target') + 1], commit)
        state.release = { draft: true, body: args[args.indexOf('--notes') + 1] }
      } else if (args[1] === 'upload') {
        assert.equal(args[3], zip)
        if (state.fail === 'upload') throw failure
        state.release!.asset = 'uploaded'
      } else {
        assert.equal(args[1], 'edit')
        assert.ok(args.includes('--draft=false'))
        assert.equal(state.release!.asset, 'uploaded')
        if (state.fail === 'edit') throw failure
        state.release!.draft = false
      }
      return ''
    }
    assert.fail('unexpected command')
  }
  function publish(change: Change = {}) {
    return publishRemote(project, { ...job, ...change }, () => {
      state.checkpoints++
      state.calls.push(['onPushed'])
      if (state.fail === 'checkpoint') throw failure
    }, run)
  }
  const calls = (word: string) => state.calls.filter(args => args.includes(word))
  return { state, publish, calls }
}

test('固定 URL 和单个 SHA refspec，不用 HEAD、强推、自动跟随标签或 npm', async () => {
  for (const url of [ssh, https, https + '.git']) {
    const { state, publish, calls } = fixture()
    state.url = state.pushUrl = url
    assert.match(await publish(), /master 已推送/)
    assert.equal(state.tip, commit)
    assert.equal(state.checkpoints, 1)
    assert.deepEqual(state.calls.at(-1), ['onPushed'])
    assert.equal(calls('push').length, 1)
    assert.deepEqual(calls('push')[0].slice(-2), [url, `${commit}:${master}`])
    assert.doesNotMatch(JSON.stringify(state.calls), /HEAD|--force|--mirror|--tags|--all-tags|npm|issue|release|ghp_/)
    assert.ok(!existsSync(state.cwd))
  }
})

test('拒绝错误目标、缩写、引用表达式、非数字工单和非 vX.Y.Z 标签，不开始外部操作', async () => {
  const { state, publish } = fixture()
  for (const change of [{ repo: 'other/project' }, { branch: 'main' }, { commit: 'HEAD' }, { base: base.slice(0, 12) },
    { commit: commit + '^' }, { taskId: 0 }, { issue: '42' as unknown as number }, { issue: -1 }, { issue: 1.5 },
    { tag: '' }, { tag: 'v1.2' }, { tag: 'v1.2.3-rc1' }, { tag: 'v1.2.3:master' }]) {
    await assert.rejects(publish(change), /指定公开仓库|SHA|编号|vX.Y.Z/)
  }
  assert.deepEqual(state.calls, [])
})

test('拒绝被替换、含凭据、附加和读写不一致的 origin，不回显地址', async () => {
  for (const [url, pushUrl] of [[ssh, `${ssh}\n${ssh}`], [ssh, ssh + '\n'], [ssh, https], [`${ssh}\n${ssh}`, ssh],
    ...[`https://${secret}@github.com/${repo}.git`, https + '/other', `git@other:${repo}.git`].map(bad => [bad, bad])]) {
    const { state, publish, calls } = fixture()
    Object.assign(state, { url, pushUrl })
    await assert.rejects(publish(), { message: 'origin 必须只有一个与指定仓库一致的读写地址' })
    assert.equal(calls('ls-remote').length + calls('push').length + state.checkpoints, 0)
  }
})

test('基准不匹配、远端缺失、夹带提交、合并提交和同名 Tag 对象均不能当作本次提交推送', async () => {
  for (const change of [{ tip: '' }, { tip: other }, { parents: `${commit} ${other}` },
    { parents: `${commit} ${base} ${other}` }, { parents: `${other} ${base}` }, { parents: commit }]) {
    const { state, publish, calls } = fixture()
    Object.assign(state, change)
    await assert.rejects(publish({ issue, tag }), /远端 master|父提交/)
    assert.equal(calls('push').length + calls('POST').length + state.checkpoints, 0)
  }
})

test('推送失败不记成功；响应丢失或记录失败时从远端恢复，不重复推送也不泄露凭据', async () => {
  for (const fail of ['push', 'lost push', 'checkpoint']) {
    const { state, publish, calls } = fixture()
    state.fail = fail
    await assert.rejects(publish({ issue }), error => {
      assert.ok(error instanceof Error && /推送/.test(error.message))
      assert.ok(!error.stack?.includes(secret) && !error.cause)
      return true
    })
    assert.equal(state.checkpoints, fail === 'checkpoint' ? 1 : 0)
    assert.equal(calls('POST').length, 0)
    state.fail = ''
    await publish()
    assert.equal(calls('push').length, fail === 'push' ? 2 : 1)
  }
})

test('远端已前进时按 SHA 核对包含关系；已记录的推送不能因远端回退自动重做', async () => {
  const { state, publish, calls } = fixture()
  state.tip = other
  state.ancestor = commit
  await publish()
  await publish({ pushed: true })
  state.tip = state.ancestor = base
  await assert.rejects(publish({ pushed: true }), /远端 master/)
  assert.equal(state.checkpoints, 1)
  assert.equal(calls('push').length, 0)
})

test('先记录推送，再拒绝 PR；评论响应丢失后按工单全部评论去重，不关单', async () => {
  const { state, publish, calls } = fixture()
  state.issueAddress = 'PR'
  await assert.rejects(publish({ issue, tag }), /PR/)
  assert.equal(state.checkpoints, 1)
  assert.equal(calls('POST').length + calls('release').length, 0)
  assert.deepEqual(state.calls.at(-2), ['onPushed'])
  state.issueAddress = `https://github.com/other/project/issues/${issue}`
  await assert.rejects(publish({ issue, pushed: true }), /指定仓库/)
  assert.equal(calls('POST').length, 0)
  state.issueAddress = `${https}/issues/${issue}`
  state.fail = 'lost comment'
  await assert.rejects(publish({ issue, pushed: true }), /已推送.*工单失败/)
  state.fail = ''
  assert.match(await publish({ issue, pushed: true }), /已评论工单 #42/)
  assert.equal(state.comments.length, 1)
  assert.match(state.comments[0], /工作.*17/)
  assert.ok(state.comments[0].includes(`${https}/commit/${commit}`))
  assert.equal(calls('close').length + calls('PATCH').length, 0)
})

test('仅显式版本打 Tag；上传或发布中断后接续草稿，不重复发包、评论或替换资产', async () => {
  const { state, publish, calls } = fixture()
  state.fail = 'upload'
  await assert.rejects(publish({ issue, tag }), /已推送.*源码包失败/)
  assert.equal(state.checkpoints, 1)
  assert.equal(state.tagRefs, `${commit}\t${ref}`)
  assert.ok(state.release?.draft)
  state.fail = 'edit'
  const retry = { issue, tag, pushed: true }
  await assert.rejects(publish(retry), /源码包失败/)
  state.fail = ''
  assert.match(await publish(retry), /已发布 v1.2.3 源码包/)
  await publish(retry)
  assert.equal(state.release?.draft, false)
  assert.equal(state.comments.length, 1)
  assert.equal(calls('create').length, 1)
  assert.equal(calls('archive').length, 2)
  assert.equal(calls('upload').length, 2)
  assert.equal(calls('push').length, 2)
  assert.doesNotMatch(JSON.stringify(state.calls), /--clobber|--force|npm|HEAD/)
  assert.ok(!existsSync(state.cwd))
})

test('核对附注标签的实际目标；不覆盖历史 Tag、其他草稿，不把查询失败当成不存在', async () => {
  const { state, publish, calls } = fixture()
  state.tip = commit
  state.tagRefs = `${other}\t${ref}`
  await assert.rejects(publish({ tag }), /Tag 已指向其他版本/)
  state.tagRefs += `\n${commit}\t${ref}^{}`
  state.fail = 'list'
  await assert.rejects(publish({ tag }), /源码包失败/)
  state.fail = ''
  state.release = { draft: true, body: '手动草稿' }
  await assert.rejects(publish({ tag }), /其他发布草稿/)
  assert.equal(calls('release').length + calls('push').length, 0)
  state.release = undefined
  await publish({ tag })
  assert.equal(calls('push').length, 0)
  assert.equal(calls('create').length, 1)
})
