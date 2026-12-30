import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { serve } from './fixture.ts'
import { simulator } from './provider.ts'

export async function gitLab(withChat = false) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'switchboard-git-test-')))
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir, APPDATA: dir,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file' }
  const project = join(dir, 'project'), bare = join(dir, 'target.git'), other = join(dir, 'other.git')
  function git(cwd: string, ...args: string[]) {
    return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  }
  const work = (...args: string[]) => git(project, ...args)
  const tip = (path = bare, branch = 'main') => git(path, 'rev-parse', '--verify', 'refs/heads/' + branch)
  git(dir, 'init', '-q', '-b', 'main', project)
  work('config', 'user.name', 'Test Fixture')
  work('config', 'user.email', 'test@example.invalid')
  const file = join(project, 'sample.txt')
  writeFileSync(file, 'one\n')
  work('add', 'sample.txt')
  work('commit', '-qm', 'base')
  for (const path of [bare, other]) git(dir, 'clone', '-q', '--bare', project, path)
  work('remote', 'add', 'origin', bare)
  const agent = join(dir, 'agent')
  mkdirSync(agent)
  // Isolate the actual server's Git as well as the independent fixture commands.
  // Log operation names only. Never allow credentials, SSH, HTTPS or non-loopback HTTP.
  const preload = join(dir, 'guard.mjs'), log = join(dir, 'calls.txt'), transcript = join(dir, 'transcript.txt')
  writeFileSync(log, '')
  writeFileSync(transcript, '')
  writeFileSync(preload, `
    import cp from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    import { appendFileSync, existsSync } from 'node:fs'
    import { join } from 'node:path'
    const home = process.env.HOME, original = cp.execFile
    for (const stream of [process.stdout, process.stderr]) {
      const write = stream.write.bind(stream)
      stream.write = (data, ...args) => { appendFileSync(join(home, 'transcript.txt'), data); return write(data, ...args) }
    }
    cp.execFile = (file, args, options, callback) => {
      if (file === 'git') {
        const op = args.find(a => ['init','config','rev-parse','status','diff','log','commit','fetch','merge','push','ls-remote'].includes(a))
        appendFileSync(join(home, 'calls.txt'), (op ?? 'git') + '\\n')
        Object.assign(options.env, { HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '',
          GIT_ALLOW_PROTOCOL: options.env.GIT_ALLOW_PROTOCOL === '' ? '' : 'file:http', GIT_TERMINAL_PROMPT: '0' })
        if (['ls-remote','fetch','push'].includes(op)) {
          const url = args[args.indexOf('--') + 1]
          if (![join(home, 'target.git'), join(home, 'other.git')].includes(url) && !/^http:\\/\\/127\\.0\\.0\\.1:\\d+\\/repo$/.test(url)) throw Error('outside fixture')
          if (op === 'ls-remote' && existsSync(join(home, 'lose-receipt')) && existsSync(join(home, 'sent'))) {
            args = ['ls-remote', join(home, 'missing-FAKE-SECRET')]
          }
          if (op === 'push') {
            if (existsSync(join(home, 'race')) && url === join(home, 'target.git')) {
              // A competing writer between the service's last ls-remote and push.
              cp.execFileSync('git', ['update-ref', 'refs/heads/main', 'refs/heads/race'], { cwd: url,
                env: { HOME: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
                  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '', GIT_ALLOW_PROTOCOL: 'file' } })
            }
            appendFileSync(join(home, 'sent'), '1')
          }
        }
      }
      return original(file, args, options, callback)
    }
    syncBuiltinESMExports()
  `)
  const model = withChat ? await simulator(join(dir, 'mock')) : undefined
  const app = await serve(dir, model?.agentDir ?? agent, true, false, undefined, pathToFileURL(preload))
  const { id } = await app.request('/projects', { path: project })
  const request = (op: string, input: object = {}) => app.request(`/projects/${id}/git/${op}`, input)
  const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean)
  const logs = () => readFileSync(transcript, 'utf8')
  return { dir, project, bare, other, file, app, id, work, git, tip, request, calls, logs,
    async close() { await app.close(); await model?.close(); rmSync(dir, { recursive: true, force: true }) } }
}
