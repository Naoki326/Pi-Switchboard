import { ApiError } from './forms.tsx'
import { applyDeskDelta, deskDeltaEncoding } from '../src/desk-delta.ts'
import type { Desk } from '../src/model.ts'

// Keep the validator with the live view, not in the browser's persistent cache.
async function requestSnapshot(path: string, etag?: string | null, headers: Record<string, string> = {}) {
  if (etag) Object.assign(headers, { 'If-None-Match': etag, 'Cache-Control': 'max-age=0' })
  const response = await fetch('./api' + path, { headers })
  if (response.status !== 304 && !response.ok) {
    throw new ApiError(await response.text(), response.headers.get('X-Switchboard-Error-Code'))
  }
  return response
}

export async function readSnapshot<T>(path: string, etag?: string | null) {
  const response = await requestSnapshot(path, etag)
  if (response.status === 304) return
  return { data: await response.json() as T, etag: response.headers.get('ETag') }
}

export async function readDeskSnapshot(work: number, base?: { data: Desk; etag: string | null }) {
  const path = '/desk?work=' + work
  const response = await requestSnapshot(path, base?.etag, { 'A-IM': deskDeltaEncoding })
  if (response.status === 304) return
  const etag = response.headers.get('ETag')
  if (response.status !== 226) return { data: await response.json() as Desk, etag }
  if (base?.etag && etag && response.headers.get('Delta-Base') === base.etag && response.headers.get('IM') === deskDeltaEncoding) {
    const data = applyDeskDelta(base.data, await response.json())
    if (data) return { data, etag }
  }
  // Do not apply a delta to another version, even if a proxy returned one.
  const full = await requestSnapshot(path, null, { 'A-IM': deskDeltaEncoding })
  if (full.status !== 200) throw Error('未收到完整工作台快照')
  return { data: await full.json() as Desk, etag: full.headers.get('ETag') }
}

export function pollWhileVisible(load: () => Promise<number>) {
  let active = true
  let pending = false
  let timer: ReturnType<typeof setTimeout> | undefined
  async function poll() {
    if (!active || pending || document.hidden) return
    pending = true
    const delay = await load()
    pending = false
    if (active && !document.hidden) timer = setTimeout(poll, delay)
  }
  function visibility() {
    clearTimeout(timer)
    void poll()
  }
  document.addEventListener('visibilitychange', visibility)
  void poll()
  return () => {
    active = false
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', visibility)
  }
}
