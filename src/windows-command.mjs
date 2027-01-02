// MSYS needs global kernel objects that AppContainer denies. Interpret
// Bash syntax in the Job, and run Node and package programs as real children.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import * as io from 'node:fs/promises'
import { join, posix, relative, resolve, sep } from 'node:path'
import { Bash, MountableFs, parse } from 'just-bash'

const script = process.argv[2] === '-c' ? process.argv[3] : readFileSync('../command.sh', 'utf8')
const root = process.cwd()
const path = name => {
  const file = join(root, posix.resolve('/', name))
  if (file !== root && !file.startsWith(root + sep)) throw Error('路径超出工作副本')
  return file
}
const stat = async name => {
  const s = await io.lstat(path(name))
  if (s.isSymbolicLink()) throw Error('开发副本不支持链接')
  return { isFile: s.isFile(), isDirectory: s.isDirectory(), isSymbolicLink: false,
    mode: s.mode, size: s.size, mtime: s.mtime, dev: s.dev, ino: s.ino }
}
const links = () => { throw Error('开发副本不支持链接') }
// ReadWriteFs walks from the drive root for new files. The token can
// traverse but not inspect those ancestors. Resolve only inside this mount.
const fs = new MountableFs()
fs.mount('/work', {
  stat, lstat: stat, exists: async name => existsSync(path(name)),
  readFile: (name, options) => io.readFile(path(name), options?.encoding ?? options ?? 'utf8'),
  readFileBuffer: name => io.readFile(path(name)),
  writeFile: (name, content, options) => io.writeFile(path(name), content, options),
  appendFile: (name, content, options) => io.appendFile(path(name), content, options),
  mkdir: (name, options) => io.mkdir(path(name), options),
  readdir: name => io.readdir(path(name)),
  rm: (name, options) => io.rm(path(name), options),
  cp: (from, to, options) => io.cp(path(from), path(to), options),
  mv: (from, to) => io.rename(path(from), path(to)),
  chmod: (name, mode) => io.chmod(path(name), mode),
  utimes: (name, atime, mtime) => io.utimes(path(name), atime, mtime),
  symlink: links, link: links, readlink: links,
  realpath: async name => '/' + relative(root, await io.realpath(path(name))).split(sep).join('/'),
  resolvePath: posix.resolve,
})

const modules = resolve('node_modules')
const programs = new Map([['node', []], ['npm', [join(import.meta.dirname, '../npm/bin/npm-cli.js')]]])
const tsc = join(modules, 'typescript/bin/tsc')
if (existsSync(tsc)) programs.set('tsc', [tsc])
if (existsSync(join(modules, 'esbuild/package.json'))) programs.set('esbuild', [join(import.meta.dirname, 'windows-esbuild.cjs')])
const { statements } = parse(script)
// Keep compound expressions, pipelines and expansions in one interpreter;
// otherwise an early child could overtake buffered output from a builtin.
const independent = statements.every(s => {
  if (s.background || s.pipelines.length !== 1 || s.pipelines[0].commands.length !== 1) return false
  const c = s.pipelines[0].commands[0]
  return c.type === 'SimpleCommand' && !c.assignments.length && c.name?.parts.length === 1 &&
    ['echo', 'printf', 'sleep', 'touch', 'cat', 'ls', 'rm', 'cp', 'mv', ...programs.keys()].includes(c.name.parts[0].value) &&
    c.args.every(a => a.parts?.every(p => p.type === 'Literal')) &&
    c.redirections.every(r => r.target?.parts?.every(p => p.type === 'Literal'))
})
let direct = false

function program([name, prefix]) {
  return { name, async execute(args, ctx) {
    const cwd = path(posix.relative('/work', ctx.cwd))
    const env = { ...process.env, ...ctx.exportedEnv, PATH: process.env.PATH, HOME: process.env.HOME, PWD: cwd }
    const child = spawn(process.execPath, [...prefix, ...args], { cwd, env, windowsHide: true,
      stdio: [ctx.stdinProvided ? 'pipe' : 'ignore', direct ? 'inherit' : 'pipe', direct ? 'inherit' : 'pipe'] })
    const stdout = [], stderr = []
    child.stdout?.on('data', part => stdout.push(part))
    child.stderr?.on('data', part => stderr.push(part))
    child.stdin?.end(Buffer.from(ctx.stdin, 'latin1'))
    const [code] = await once(child, 'close')
    return { exitCode: code ?? 1, stdout: Buffer.concat(stdout).toString('latin1'), stdoutKind: 'bytes',
      stderr: Buffer.concat(stderr).toString() }
  } }
}

const shell = new Bash({ fs, cwd: '/work', env: { ...process.env, PATH: '/usr/bin:/bin', HOME: '/home' },
  customCommands: Array.from(programs, program) })

// Only inherit the console for a single native command whose output is
// not consumed by Bash. A redirected or piped child returns bytes to Bash.
for (const part of independent ? statements.map(s => s.sourceText) : [script]) {
  const [statement, more] = parse(part).statements
  const c = statement?.pipelines[0].commands[0]
  direct = !more && !statement?.background && statement?.pipelines.length === 1 &&
    statement.pipelines[0].commands.length === 1 && c.type === 'SimpleCommand' &&
    programs.has(c.name?.parts[0]?.value) && c.redirections.every(r => r.operator.startsWith('<')) &&
    !part.includes('$(') && !part.includes('`')
  const result = await shell.exec(part)
  process.stdout.write(result.stdout)
  process.stderr.write(result.stderr)
  process.exitCode = result.exitCode
}
