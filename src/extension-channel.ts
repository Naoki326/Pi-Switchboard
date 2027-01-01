import { Type, type Static, type TSchema } from 'typebox'
import { Value } from 'typebox/value'
import type { extensionDialogs } from './extension-dialogs.ts'
import { openExtensionIsolation } from './extension-isolate.ts'
import type { ExtensionEntry } from './extension-snapshot.ts'

const registration = { name: Type.String({ minLength: 1 }), description: Type.Optional(Type.String()) }
const issues = Type.Array(Type.Object({ index: Type.Integer(), event: Type.String(), error: Type.String() }))
const toolResult = Type.Object({
  content: Type.Array(Type.Union([
    Type.Object({ type: Type.Literal('text'), text: Type.String() }),
    Type.Object({ type: Type.Literal('image'), data: Type.String(), mimeType: Type.String() }),
  ])),
  details: Type.Unknown(), isError: Type.Optional(Type.Boolean()),
})
const response = Type.Object({
  tool: Type.Optional(toolResult),
  added: Type.Array(Type.Object({ customType: Type.String({ minLength: 1 }), data: Type.Optional(Type.Unknown()) })),
  status: Type.Record(Type.String(), Type.Union([Type.String(), Type.Null()])),
  notices: Type.Array(Type.String()), editorText: Type.Optional(Type.String()), issues,
})
const manifest = Type.Object({
  issues,
  entries: Type.Array(Type.Union([Type.Object({ error: Type.String() }), Type.Object({
    events: Type.Array(Type.String()),
    tools: Type.Array(Type.Object({ name: Type.String({ pattern: '^[a-zA-Z0-9_.-]+$' }), label: Type.String(),
      description: Type.String(), exposure: Type.Union([Type.Literal('direct'), Type.Literal('codemode'), Type.Literal('deferred'), Type.Literal('model-only'), Type.Literal('hidden')]),
      parameters: Type.Object({ type: Type.Literal('object'), properties: Type.Object({}) }),
    })),
    flags: Type.Array(Type.Object({ ...registration, enabled: Type.Optional(Type.Boolean()) })),
    shortcuts: Type.Array(Type.Object(registration)),
  })])),
  commands: Type.Array(Type.Object(registration)),
})

type Dialogs = ReturnType<typeof extensionDialogs>
const prompt = { key: Type.String(), title: Type.String(), timeout: Type.Optional(Type.Number()) }
const interaction = Type.Union([
  Type.Object({ kind: Type.Literal('screens'), screens: Type.Array(Type.Object({ key: Type.String(), lines: Type.Array(Type.String()) })) }),
  Type.Object({ ...prompt, kind: Type.Literal('select'), value: Type.Array(Type.String()) }),
  Type.Object({ ...prompt, kind: Type.Literal('confirm'), value: Type.String() }),
  Type.Object({ ...prompt, kind: Type.Union([Type.Literal('input'), Type.Literal('editor')]), value: Type.Optional(Type.String()) }),
])

function interactiveUI(dialogs: Dialogs, send: (reply: object) => void) {
  const screens = new Map<string, { lines: string[]; remove(): void }>()
  let drawn: (() => void) | undefined
  let closed = false
  function apply(message: Static<typeof interaction>) {
    if (message.kind === 'screens') {
      for (const [key, screen] of screens) {
        if (message.screens.some(s => s.key === key)) continue
        screen.remove()
        screens.delete(key)
      }
      for (const { key, lines } of message.screens) {
        const current = screens.get(key)
        if (current) current.lines = lines
        else screens.set(key, { lines, remove: dialogs.show({
          lines: () => screens.get(key)?.lines ?? [],
          input: (input, columns, rows) => new Promise<void>(resolve => {
            drawn = resolve
            send({ key, input, columns, rows })
          }),
          cancel: () => new Promise<void>(resolve => { drawn = resolve; send({ key, cancel: true }) }),
        }) })
      }
    } else {
      const { title, key, timeout } = message
      const answer = message.kind === 'select' ? dialogs.ui.select!(title, message.value, { timeout })
        : message.kind === 'confirm' ? dialogs.ui.confirm!(title, message.value, { timeout })
        : message.kind === 'editor' ? dialogs.ui.editor!(title, message.value)
        : dialogs.ui.input!(title, message.value, { timeout })
      void answer.then(value => { if (!closed) send({ key, value }) })
    }
    drawn?.()
    drawn = undefined
  }
  return { apply, close() {
    closed = true
    for (const screen of screens.values()) screen.remove()
    drawn?.()
  } }
}

export async function openExtensionChannel(signal: AbortSignal, paths: (string | ExtensionEntry)[]) {
  const box = await openExtensionIsolation(signal, paths)
  const stream = box.output.setEncoding('utf8')[Symbol.asyncIterator]()
  let buffer = ''
  async function receive() {
    while (!buffer.includes('\n')) {
      const { value, done } = await stream.next()
      if (done) throw Error('插件隔离进程已退出')
      buffer += value
      if (buffer.length > 4 * 1024 * 1024) throw Error('插件响应过大')
    }
    const end = buffer.indexOf('\n')
    const line = buffer.slice(0, end)
    buffer = buffer.slice(end + 1)
    try { return JSON.parse(line) }
    catch { throw Error('插件响应格式无效') }
  }
  async function request<T extends TSchema>(body: object, schema: T, update?: (value: Static<typeof toolResult>) => void, dialogs?: Dialogs): Promise<Static<T>> {
    signal.throwIfAborted()
    const id = crypto.randomUUID()
    const timer = setTimeout(() => { void box.close().catch(() => {}) }, dialogs ? 150_000 : 15_000)
    const ui = dialogs && interactiveUI(dialogs, reply => box.input.write(JSON.stringify({ id, reply }) + '\n'))
    try {
      box.input.write(JSON.stringify({ ...body, id, interactive: !!ui }) + '\n')
      while (true) {
        const frame = await receive()
        signal.throwIfAborted()
        if (frame?.id !== id) throw Error('插件响应编号不符')
        if (typeof frame.error === 'string') throw Error(frame.error)
        if (ui && Value.Check(interaction, frame.ui)) {
          ui.apply(frame.ui)
          continue
        }
        if (Value.Check(toolResult, frame.update)) {
          update?.(frame.update)
          continue
        }
        if (!Value.Check(schema, frame.result)) throw Error('插件响应内容无效')
        return frame.result
      }
    } finally { clearTimeout(timer); ui?.close() }
  }
  try {
    const info = await request({ paths: box.paths }, manifest)
    if (info.entries.length !== paths.length) throw Error('插件清单与所选入口不符')
    async function invoke(body: object, update?: (value: Static<typeof toolResult>) => void, dialogs?: Dialogs) {
      const result = await request(body, response, update, dialogs)
      if (result.added.some(e => e.customType.startsWith('switchboard.'))) throw Error('不能写入保留的业务条目')
      return result
    }
    return { ...info, invoke, close: box.close }
  } catch (error) {
    await box.close()
    throw error
  }
}
