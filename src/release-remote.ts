import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const repo = 'Naoki326/Pi-Switchboard'
const master = 'refs/heads/master'
const ssh = `git@github.com:${repo}.git`
const https = `https://github.com/${repo}`
const sha = /^[0-9a-f]{40}$/

type Job = {
  repo: string; branch: string; commit: string; base: string; taskId: number
  issue?: number; tag?: string; pushed: boolean
}
type Run = (file: 'git' | 'gh', args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => Promise<string>
type Command = (...args: string[]) => Promise<string>

const execute: Run = (file, args, options) => new Promise((ok, fail) => {
  const child = execFile(file, args, { ...options, shell: false, windowsHide: true, timeout: file === 'git' && args[0] === 'push' ? 900_000 : 60_000 },
    (error, stdout) => error ? fail(error) : ok(stdout))
  child.stdin?.end()
})

// Never propagate command text, stdout, stderr or the original exception to the board.
class PublishError extends Error {}

async function comment(gh: Command, issue: number, task: number, commit: string) {
  const path = `repos/${repo}/issues/${issue}`
  const address = await gh('api', path, '--jq', 'if .pull_request then "PR" else .html_url end')
  if (address === 'PR') throw new PublishError('指定的编号是 PR，不能作为工单评论')
  if (address !== `${https}/issues/${issue}`) throw new PublishError('无法确认指定仓库的 GitHub 工单')

  const marker = `<!-- switchboard:${task}:${commit} -->`
  const comments = path + '/comments'
  const found = await gh('api', comments, '--paginate', '--jq', `.[] | select(.body | contains("${marker}")) | .id`)
  if (!found) {
    const body = `工作 \`#${task}\` 已上线：[提交 ${commit.slice(0, 12)}](${https}/commit/${commit})\n\n${marker}`
    await gh('api', comments, '--method', 'POST', '-f', 'body=' + body, '--silent')
  }
}

type Remote = { git: Command; gh: Command; push: (refspec: string) => Promise<string>; url: string }

async function release({ git, gh, push, url }: Remote, tag: string, commit: string) {
  const ref = 'refs/tags/' + tag
  const refs = await git('ls-remote', url, ref, ref + '^{}')
  if (!refs) {
    await push(`${commit}:${ref}`)
  } else {
    // An existing annotated tag has both a tag object and its peeled target.
    const lines = refs.split(/\r?\n/)
    if (!lines.includes(`${commit}\t${ref}`) && !lines.includes(`${commit}\t${ref}^{}`)) {
      throw new PublishError('远端 Tag 已指向其他版本，未覆盖')
    }
  }

  const zip = `Pi-Switchboard-${tag}-${commit}.zip`
  const notes = `源码：[${commit}](${https}/commit/${commit})`
  const target = ['--repo', `github.com/${repo}`]
  // List drafts as well. An API failure is not evidence that a release is absent.
  const record = await gh('api', `repos/${repo}/releases`, '--paginate', '--jq',
    `.[] | select(.tag_name == "${tag}") | {draft, body, asset: ([.assets[] | select(.name == "${zip}") | .state] | first)} | @json`)
  const current = record ? JSON.parse(record) : undefined
  if (current?.draft && current.body !== notes) throw new PublishError('该版本已有其他发布草稿，未改动')
  if (current?.asset && current.asset !== 'uploaded') throw new PublishError('同名源码包尚未上传完成，未覆盖')
  if (!current?.asset) {
    await git('archive', '--format=zip', `--prefix=Pi-Switchboard-${tag}/`, '--output=' + zip, commit)
    if (!current) {
      await gh('release', 'create', tag, ...target, '--verify-tag', '--target', commit, '--draft', '--title', tag, '--notes', notes)
    }
    await gh('release', 'upload', tag, zip, ...target)
  }
  if (!current || current.draft) await gh('release', 'edit', tag, ...target, '--draft=false')
}

async function openRemote(project: string, cwd: string, run: Run): Promise<Remote> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|GH_HOST$|GH_REPO$)/i.test(key)))
  // Match the Windows OpenSSH client used by the host's working origin.
  // Git for Windows' bundled ssh interprets ProxyCommand differently.
  const sshClient = process.platform === 'win32' ? (process.env.SystemRoot ?? 'C:/Windows').replaceAll('\\','/') + '/System32/OpenSSH/ssh.exe' : 'ssh'
  Object.assign(env, { GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: `"${sshClient}" -o BatchMode=yes`, GCM_INTERACTIVE: 'never' })
  const gh: Command = async (...args) => (await run('gh', args, { cwd, env })).trim()
  const local: Command = async (...args) => (await run('git', ['-C', resolve(project), ...args], { cwd, env })).replace(/\r?\n$/, '')
  const url = await local('remote', 'get-url', '--all', 'origin')
  const destination = await local('remote', 'get-url', '--push', '--all', 'origin')
  if (![ssh, https, https + '.git'].includes(url) || destination !== url) {
    throw new PublishError('origin 必须只有一个与指定仓库一致的读写地址')
  }
  const objects = await local('rev-parse', '--path-format=absolute', '--git-path', 'objects')
  // Borrow only objects. No project refs, hooks, URL rewrites, push defaults,
  // grafts, replacement refs or working tree are used for network operations.
  const isolated = { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '', GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects),
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.followRedirects', GIT_CONFIG_VALUE_0: 'false' }
  const git: Command = async (...args) => (await run('git', args, { cwd, env: isolated })).trim()
  await git('init', '--bare', '--template=', '-q')
  async function push(refspec: string) {
    const args = ['push', '--no-follow-tags', '--recurse-submodules=no', url, refspec]
    if (url === ssh) return git(...args)
    // The isolated repository has no credential helper. Keep auth out of argv and URLs.
    const token = await gh('auth', 'token', '--hostname', 'github.com')
    const value = Buffer.from('x-access-token:' + token).toString('base64')
    return run('git', args, { cwd, env: { ...isolated, GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_1: 'http.https://github.com/.extraHeader', GIT_CONFIG_VALUE_1: 'Authorization: Basic ' + value } })
  }
  return { git, gh, push, url }
}

export async function publishRemote(project: string, job: Job, onPushed: () => void, run: Run = execute): Promise<string> {
  const { commit, base, taskId, issue, tag, pushed } = job
  if (job.repo !== repo || job.branch !== 'master') throw Error('只允许发布到指定公开仓库的 master')
  if (typeof commit !== 'string' || typeof base !== 'string' || !sha.test(commit) || !sha.test(base)) throw Error('需要完整的提交和基准 SHA')
  if (!Number.isSafeInteger(taskId) || taskId <= 0) throw Error('工作编号无效')
  if (issue !== undefined && (!Number.isSafeInteger(issue) || issue <= 0)) throw Error('工单编号必须是正整数')
  if (tag !== undefined && (typeof tag !== 'string' || !/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag))) {
    throw Error('发包版本必须是 vX.Y.Z')
  }

  let reason = '无法准备独立的发布目录'
  try {
    const cwd = await mkdtemp(join(tmpdir(), 'switchboard-publish-'))
    try {
      reason = '无法核对项目 origin 和 Git 对象库'
      const remote = await openRemote(project, cwd, run)
      const { git, gh, push, url } = remote

      reason = '无法核对远端 master 的提交'
      const head = await git('ls-remote', '--refs', url, master)
      const tip = head.split('\t')[0]
      if (!sha.test(tip) || head !== `${tip}\t${master}`) throw new PublishError('远端 master 缺失或不明确')
      if (tip === base && !pushed && tip !== commit) {
        reason = '无法核对上线提交的父提交'
        if (await git('rev-list', '--no-walk', '--parents', commit) !== `${commit} ${base}`) {
          throw new PublishError('上线提交必须仅以上线基准为父提交，未推送其他历史')
        }
        reason = '推送 master 失败，请核对远端进度和写入权限后重试'
        await push(`${commit}:${master}`)
      } else if (tip !== commit) {
        // The remote may have advanced after a successful push with a lost response.
        const ancestor = await gh('api', `repos/${repo}/compare/${commit}...${tip}`, '--jq', '.merge_base_commit.sha')
        if (ancestor !== commit) throw new PublishError('远端 master 与基准不符且未包含上线提交，未推送')
      }
      if (!pushed) {
        reason = '已推送，但记录推送状态失败'
        onPushed()
      }
      const status = ['master 已推送']
      if (issue !== undefined) {
        reason = '已推送，但核对或评论 GitHub 工单失败'
        await comment(gh, issue, taskId, commit)
        status.push(`已评论工单 #${issue}`)
      }
      if (tag !== undefined) {
        reason = '已推送，但核对 Tag 或发布源码包失败'
        await release(remote, tag, commit)
        status.push(`已发布 ${tag} 源码包`)
      }
      reason = '发布完成，但清理临时目录失败'
      return status.join('，')
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  } catch (error) {
    if (error instanceof PublishError) throw error
    throw Error(reason)
  }
}
