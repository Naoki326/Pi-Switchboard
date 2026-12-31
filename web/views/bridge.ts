import type { Target } from '../../src/artifacts/contract.ts'
import { bounded, contextData, eventData, reply, type ViewContext, type ViewError, type ViewEvent, type ViewResult } from './protocol.ts'
import { runner } from './runner.ts'

type Options = {
  source: string
  context: ViewContext
  targets: Target[]
  onResult(result: ViewResult): void
  onError(reason: ViewError): void
}

export function openView({ source, context, targets, onResult, onError }: Options) {
  const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')
  const frame = document.createElement('iframe')
  frame.hidden = true
  frame.sandbox.add('allow-scripts')
  frame.referrerPolicy = 'no-referrer'
  const { port1, port2 } = new MessageChannel()
  const loading = new AbortController()
  let phase: 'connecting' | 'busy' | 'idle' | 'disposing' | 'closed' = 'connecting'
  let n = 0
  let user = false
  let payload: string
  const times: number[] = []
  let timer = window.setTimeout(() => fail('timeout'), 3000)

  function close() {
    clearTimeout(timer)
    phase = 'closed'
    loading.abort()
    port1.onmessage = port1.onmessageerror = frame.onload = null
    port1.close()
    port2.close()
    frame.remove()
  }
  function fail(reason: ViewError) {
    if (phase === 'closed' || phase === 'disposing') return
    if (phase === 'connecting') close()
    else {
      clearTimeout(timer)
      phase = 'disposing'
      port1.postMessage({ id, api: 1, n: ++n, type: 'stop' })
      timer = window.setTimeout(close, 100)
    }
    onError(reason)
  }
  function invalid(error: unknown) {
    const code = error instanceof Error && error.message
    fail(code === 'selection' || code === 'limit' || code === 'unsupported' || code === 'compute' || code === 'timeout' ? code : 'protocol')
  }
  function submit(type: 'mount' | 'update', payload: string) {
    const now = performance.now()
    while (times.length && now - times[0] >= 1000) times.shift()
    if (times.length >= 30) return fail('limit')
    times.push(now)
    phase = 'busy'
    port1.postMessage({ id, api: 1, n: ++n, type, payload, source: type === 'mount' ? source : undefined })
  }
  port1.onmessageerror = () => fail('protocol')
  port1.onmessage = ({ data }) => {
    if (phase === 'closed') return
    if (phase === 'disposing') {
      if (data?.id === id && data.api === 1 && data.type === 'released' && (data.n === n || data.n === n - 1)) close()
      return
    }
    if (phase === 'idle') return fail('protocol')
    let result
    try { result = reply(data, id, n, targets, user) } catch (error) { return invalid(error) }
    if (result === 'ready') {
      // UTF-16 pages stay below 64 KiB even for three-byte BMP characters.
      const pageSize = 16384
      let offset = 0
      while (payload.length - offset > pageSize) {
        port1.postMessage({ id, api: 1, n: ++n, type: 'page', payload: payload.slice(offset, offset + pageSize) })
        offset += pageSize
      }
      submit('mount', payload.slice(offset))
      payload = ''
      return
    }
    clearTimeout(timer)
    phase = 'idle'
    onResult(result)
  }
  async function launch() {
    const response = await fetch('./view-worker.js', { signal: loading.signal, mode: 'same-origin', redirect: 'error' })
    if (!response.ok || !response.headers.get('content-type')?.includes('javascript')) throw Error('unsupported')
    const runtime = await response.blob()
    if (phase !== 'connecting') return
    frame.onload = () => {
      frame.onload = null
      frame.contentWindow?.postMessage({ id, api: 1, type: 'connect', runtime }, '*', [port2])
    }
    frame.srcdoc = runner
    document.body.append(frame)
  }
  try {
    bounded(source, 512 * 1024)
    payload = bounded(JSON.stringify(contextData(context)), 2 * 1024 * 1024)
    targets = JSON.parse(JSON.stringify(targets))
    void launch().catch(() => fail('unsupported'))
  } catch (error) { invalid(error) }

  return {
    update(event: ViewEvent, input?: Event) {
      if (phase !== 'idle') return false
      user = (event.type === 'input' || event.type === 'select') && input instanceof Event && input.isTrusted &&
        ['click', 'input', 'change', 'keydown', 'pointerup'].includes(input.type)
      timer = window.setTimeout(() => fail('timeout'), 500)
      try { submit('update', bounded(JSON.stringify(eventData(event, targets)), 64 * 1024)) } catch (error) { invalid(error) }
      return true
    },
    dispose() {
      if (phase === 'closed' || phase === 'disposing') return
      if (phase === 'connecting') return close()
      clearTimeout(timer)
      phase = 'disposing'
      port1.postMessage({ id, api: 1, n: ++n, type: 'dispose' })
      timer = window.setTimeout(close, 100)
    },
  }
}
