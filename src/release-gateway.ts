import { readFileSync } from 'node:fs'
import { request as http } from 'node:http'
import { request as https } from 'node:https'
import { join } from 'node:path'

export type Gateway = { entry: string; externalHost?: string; externalStatus?: 200 | 401 }

// Host-only deployment data. A direct service has no reverse proxy to probe.
export function readGateway(dir: string): Gateway | undefined {
  let raw: string
  try { raw = readFileSync(join(dir, 'release-gateway.json'), 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const { entry, externalHost, externalStatus } = JSON.parse(raw)
  const url = new URL(entry)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !url.pathname.endsWith('/')) {
    throw Error('请核对宿主 release-gateway.json 的工作台入口，使用以 / 结尾、不含凭据或参数的 HTTP(S) 地址。')
  }
  if (externalHost !== undefined && (typeof externalHost !== 'string' || !externalHost)) throw Error('请核对外部入口的 Host')
  if (externalStatus !== undefined && (!externalHost || (externalStatus !== 200 && externalStatus !== 401))) {
    throw Error('externalStatus 需要配置 externalHost，且只能是 200 或 401')
  }
  return { entry: url.href, externalHost, externalStatus }
}

export async function checkGateway({ entry, externalHost, externalStatus }: Gateway) {
  const url = new URL(entry)
  const request = url.protocol === 'https:' ? https : http
  // Only the HTTP Host and TLS name come from the entry. Never resolve a
  // public hostname, follow redirects or send a portal session to the probe.
  function probe(host: string) {
    return new Promise<{ status: number | undefined; challenge?: string }>((resolve, reject) => {
      request({ host: '127.0.0.1', port: url.port || undefined, path: url.pathname, method: 'HEAD', headers: { Host: host },
        agent: false, signal: AbortSignal.timeout(5000) }, response => {
        response.resume()
        resolve({ status: response.statusCode, challenge: response.headers['www-authenticate'] })
      }).on('error', reject).end()
    })
  }
  const local = await probe(url.host)
  if (!externalHost) {
    if (local.status !== 401) throw Error(`统一入口未返回预期的登录保护：${local.status}`)
    return
  }
  if (local.status !== 200) throw Error(`本机统一入口状态异常：${local.status}`)
  const external = await probe(externalHost)
  if (externalStatus === 200) {
    if (external.status !== 200 || external.challenge !== undefined) throw Error(`外部入口应免登录且不返回登录质询，实际状态：${external.status}`)
    return
  }
  if (external.status !== 401 || !external.challenge) throw Error('统一入口没有返回预期的登录保护')
}
