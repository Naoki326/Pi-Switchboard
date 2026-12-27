import { readdirSync, realpathSync, statSync } from 'node:fs'
import { open, opendir, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, parse, relative, sep } from 'node:path'
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

function local(path: string) {
  return process.platform === 'win32' ? /^[a-z]:[\\/]/i.test(path) : isAbsolute(path)
}

export function projectRoot(input: string): string {
  if (!local(input)) throw Error('请选择本机目录的绝对路径')
  try {
    const path = realpathSync.native(input)
    if (local(path) && statSync(path).isDirectory()) return path
  } catch {
    throw Error('目录不存在或无法访问')
  }
  throw Error('所选路径不是本机目录')
}

export function browse(input: string): { path: string; parent: string | null; folders: string[] } {
  const path = projectRoot(input || process.cwd())
  const parent = dirname(path)
  try {
    const folders = readdirSync(path, { withFileTypes: true })
      .filter(entry => entry.isDirectory()).map(entry => join(path, entry.name)).sort()
    return { path, parent: parent === path ? null : parent, folders }
  } catch {
    throw Error('无法读取目录内容')
  }
}

async function result(rows: AsyncIterable<string>, empty: string) {
  let text = ''
  let count = 0
  let remaining = DEFAULT_MAX_BYTES
  for await (const row of rows) {
    const line = (count ? '\n' : '') + row
    const size = Buffer.byteLength(line)
    if (count === DEFAULT_MAX_LINES || size > remaining) {
      if (!count) text = new TextDecoder().decode(Buffer.from(row).subarray(0, remaining), { stream: true })
      text += '\n[结果已截断]'
      break
    }
    text += line
    remaining -= size
    count++
  }
  return { content: [{ type: 'text' as const, text: count || text ? text : empty }], details: undefined }
}

async function* list(path: string, signal?: AbortSignal) {
  for await (const entry of await opendir(path)) {
    signal?.throwIfAborted()
    yield entry.name + (entry.isDirectory() ? '/' : '')
  }
}

async function* lines(path: string, signal?: AbortSignal, range?: { offset?: number; limit?: number }) {
  const file = await open(path, 'r')
  try {
    const { buffer, bytesRead } = await file.read({ position: 0 })
    if (buffer.subarray(0, bytesRead).includes(0)) {
      if (range) throw Error('只能读取文本文件')
      return
    }
    const { offset = 1, limit = Infinity } = range ?? {}
    let number = 0
    for await (const line of file.readLines({ signal })) {
      if (++number < offset) continue
      yield line
      if (number - offset + 1 >= limit) break
    }
  } finally { await file.close() }
}

async function* search(root: string, path: string, pattern: string, signal?: AbortSignal) {
  const pending = [path]
  while (pending.length) {
    signal?.throwIfAborted()
    const current = pending.pop()!
    const info = await stat(current)
    if (info.isDirectory()) {
      for await (const entry of await opendir(current)) {
        signal?.throwIfAborted()
        if (entry.isFile() || entry.isDirectory()) pending.push(join(current, entry.name))
      }
    } else if (info.isFile()) {
      let number = 0
      for await (const line of lines(current, signal)) {
        number++
        if (line.includes(pattern)) yield `${relative(root, current)}:${number}:${line}`
      }
    }
  }
}

export function projectTools(cwd: string): ToolDefinition[] {
  const root = projectRoot(cwd)
  const prefix = join(root, sep)
  function inside(path: string) {
    if (path !== root && !path.startsWith(prefix)) throw Error('路径超出项目目录')
    return path
  }
  function resolve(input: string) {
    if (parse(input).root) throw Error('请使用项目相对路径')
    const path = inside(join(root, input))
    let target: string
    try { target = realpathSync.native(path) } catch { throw Error('路径不存在或无法访问') }
    return inside(target)
  }
  const path = Type.String({ description: '相对项目目录的路径，根目录用 .' })
  return [
    defineTool({
      name: 'ls', label: '列出目录', description: '列出项目目录中的文件和子目录。',
      parameters: Type.Object({ path }),
      async execute(_id, { path }, signal) {
        return result(list(resolve(path), signal), '空目录')
      },
    }),
    defineTool({
      name: 'read', label: '读取文本', description: '读取项目文本文件。offset 从第 1 行起，limit 为行数。',
      parameters: Type.Object({
        path, offset: Type.Optional(Type.Integer({ minimum: 1 })), limit: Type.Optional(Type.Integer({ minimum: 1 })),
      }),
      async execute(_id, { path, offset, limit }, signal) {
        const file = resolve(path)
        if (!(await stat(file)).isFile()) throw Error('请选择文本文件')
        return result(lines(file, signal, { offset, limit }), '没有可读行')
      },
    }),
    defineTool({
      name: 'grep', label: '搜索文本', description: '在项目文件或目录中按字面子串搜索，返回相对路径、行号和匹配行。递归时跳过链接。',
      parameters: Type.Object({ path, pattern: Type.String() }),
      async execute(_id, { path, pattern }, signal) {
        return result(search(root, resolve(path), pattern, signal), '未找到匹配行')
      },
    }),
  ]
}
