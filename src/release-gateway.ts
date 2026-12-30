import { request } from 'node:http'

export const gatewayPath = '/apps/switchboard/'

export async function checkGateway(port = 8080) {
  // The gateway distinguishes direct loopback access from forwarded requests
  // by Host. The documentation-only IP is a header, never a network target.
  function probe(host: string) {
    return new Promise<{ status: number | undefined; challenge?: string }>((resolve, reject) => {
      request({ host: '127.0.0.1', port, path: gatewayPath, method: 'HEAD', headers: { Host: host },
        agent: false, signal: AbortSignal.timeout(5000) }, response => {
        response.resume()
        resolve({ status: response.statusCode, challenge: response.headers['www-authenticate'] })
      }).on('error', reject).end()
    })
  }
  const local = await probe(`127.0.0.1:${port}`)
  if (local.status !== 200) throw Error(`本机统一入口状态异常：${local.status}`)
  const external = await probe(`192.0.2.1:${port}`)
  if (external.status !== 401 || !external.challenge) throw Error('统一入口没有返回预期的登录保护')
}
