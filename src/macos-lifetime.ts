// One lifetime per handle, not per Run ID (a handback can reuse the ID).
export function lifetime(release: () => Promise<void>) {
  const stop = new AbortController()
  const pending = new Set<Promise<unknown>>()
  let closing: Promise<void> | undefined

  function track<A extends unknown[], T>(operation: (...args: A) => Promise<T>) {
    return async (...args: A) => {
      stop.signal.throwIfAborted()
      const task = operation(...args)
      pending.add(task)
      try { return await task } finally { pending.delete(task) }
    }
  }

  function close() {
    stop.abort(Error('工作区已关闭'))
    // Don't unlink a working tree/index until sandbox reaping and Git have settled.
    return closing ??= Promise.allSettled(pending).then(release)
  }
  return { track, close, signal: stop.signal }
}
