import type { DatabaseSync } from 'node:sqlite'
import type { Express } from 'express'
import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent'
import type { TerminalScreen } from './extension-terminal.ts'

export type ExtensionPrompt = {
  id: string
  kind: 'input' | 'editor' | 'select' | 'confirm' | 'custom'
  title: string
  scope?: string
  message?: string
  options?: string[]
  placeholder?: string
  prefill?: string
  lines?: string[]
  expiresAt?: number
}
export type ExtensionReply = { abandon?: boolean; value?: string | boolean; cancel?: boolean; key?: string; columns?: number; rows?: number; poll?: boolean }
type Question = {
  prompt: ExtensionPrompt
  screen?: TerminalScreen
  answer: (value?: string | boolean) => void
}
type Channel = ReturnType<typeof extensionDialogs>
const channels = new WeakMap<DatabaseSync, Map<string, Channel>>()

export function mountDialogs(app: Express, db: DatabaseSync) {
  const active = new Map<string, Channel>()
  channels.set(db, active)
  app.post('/api/extension-ui/:id', async (req, res) => {
    const dialog = active.get(req.params.id)
    if (!dialog) return res.json({ done: true })
    res.json(await dialog.reply(req.params.id, req.body ?? {}))
  })
}

export function extensionPrompts(db: DatabaseSync) {
  const prompts = Array.from(new Set(channels.get(db)?.values())).flatMap(dialog => dialog.visible())
  return prompts.length ? prompts : undefined
}

// A command keeps its native Promise and resumes in the same SDK context. Only its
// next screen or final result crosses HTTP. Background turns publish via the desk.
export function extensionDialogs(db: DatabaseSync, scope?: string, signal?: AbortSignal) {
  const active = channels.get(db)!
  const questions: Question[] = []
  let stopped = false
  let answered = false
  let command: Promise<unknown>
  let published: string | undefined
  let changed = Promise.withResolvers<void>()
  let waiting = false
  let lease: NodeJS.Timeout | undefined
  function abandon() {
    if (published) active.delete(published)
    stop()
  }
  const current = () => {
    const item = questions[0]
    if (item && item.screen) item.prompt.lines = item.screen.lines()
    return item?.prompt
  }
  function update() {
    changed.resolve()
    changed = Promise.withResolvers<void>()
  }
  function add(question: Question) {
    const { id } = question.prompt
    // An input handler can open a nested prompt before completing its own screen.
    questions.unshift(question)
    if (scope) active.set(id, channel)
    update()
    return () => {
      const index = questions.indexOf(question)
      if (index < 0) return
      questions.splice(index, 1)
      if (scope) active.delete(id)
      update()
    }
  }
  function stop() {
    stopped = true
    if (signal?.aborted && published) {
      clearTimeout(lease)
      active.delete(published)
    }
    signal?.removeEventListener('abort', stop)
    for (const q of [...questions]) q.answer()
  }
  function ask(prompt: Omit<ExtensionPrompt, 'id'>, opts?: { signal?: AbortSignal; timeout?: number }) {
    if (stopped || opts?.signal?.aborted) return Promise.resolve(undefined)
    return new Promise<string | boolean | undefined>(resolve => {
      const cancel = () => answer()
      function answer(value?: string | boolean) {
        clearTimeout(timer)
        opts?.signal?.removeEventListener('abort', cancel)
        remove()
        resolve(value)
      }
      const expiresAt = opts?.timeout === undefined ? undefined : Date.now() + opts.timeout
      const remove = add({ prompt: { ...prompt, scope, id: crypto.randomUUID(), expiresAt }, answer })
      const timer = opts?.timeout === undefined ? undefined : setTimeout(cancel, opts.timeout)
      opts?.signal?.addEventListener('abort', cancel, { once: true })
    })
  }
  const text = async (value: ReturnType<typeof ask>) => {
    const result = await value
    return typeof result === 'string' ? result : undefined
  }
  const ui: Partial<ExtensionUIContext> = {
    select: (title, options, opts) => text(ask({ kind: 'select', title, options }, opts)),
    input: (title, placeholder, opts) => text(ask({ kind: 'input', title, placeholder }, opts)),
    editor: (title, prefill) => text(ask({ kind: 'editor', title, prefill })),
    confirm: async (title, message, opts) => await ask({ kind: 'confirm', title, message }, opts) === true,
  }
  function show(screen: TerminalScreen) {
    if (stopped) { queueMicrotask(() => screen.cancel()); return () => {} }
    return add({ prompt: { id: crypto.randomUUID(), kind: 'custom', title: 'Pi 插件终端', scope }, screen, answer: () => screen.cancel() })
  }
  async function next(): Promise<unknown> {
    clearTimeout(lease)
    if (published) active.delete(published)
    while (!questions.length) {
      const result = await Promise.race([command, changed.promise])
      if (result !== undefined) return result
    }
    const prompt = current()!
    published = prompt.id
    active.set(prompt.id, channel)
    // The panel polls while open. Allow two one-minute background browser timer
    // cycles; an unreachable tab must not strand the scope's command queue.
    lease = setTimeout(abandon, 120_000).unref()
    return { interaction: prompt }
  }
  function start(operation: Promise<object>) {
    command = operation.finally(stop)
    // The plugin may fail or time out between HTTP requests.
    void command.catch(() => {})
    return next()
  }
  async function reply(id: string, body: ExtensionReply): Promise<unknown> {
    const q = questions[0]
    if (waiting) return { done: true }
    if (!scope && body.abandon) {
      clearTimeout(lease)
      abandon()
      return { done: true }
    }
    if (q?.prompt.id === id) {
      if (body.cancel) await q.answer()
      else if (q.screen) {
        const { key = '', columns, rows } = body
        if (typeof key !== 'string' || [columns, rows].some(n => n !== undefined && (!Number.isSafeInteger(n) || n <= 0))) throw Error('终端输入无效')
        if (key || columns || rows) await q.screen.input(key, columns, rows)
      } else if (!body.poll) {
        const { value } = body
        if (q.prompt.kind === 'confirm' ? typeof value !== 'boolean'
          : typeof value !== 'string' || (q.prompt.options && !q.prompt.options.includes(value))) throw Error('请按插件提示作答')
        answered = true
        q.answer(value)
      }
    }
    if (scope) return questions[0]?.prompt.id === id ? { interaction: current() } : { done: true }
    waiting = true
    try { return await next() } finally { waiting = false }
  }
  const channel = { ui, show, stop, start, reply, answered: () => answered, visible: () => scope && questions.length ? [current()!] : [] }
  signal?.addEventListener('abort', stop, { once: true })
  if (signal?.aborted) stop()
  return channel
}
