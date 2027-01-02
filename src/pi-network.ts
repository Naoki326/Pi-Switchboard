import type { Network } from './network.ts'

export function piLabEnabledFor(provider: string, model: string) {
  if (process.env.SWITCHBOARD_LAB !== '1') return false
  const selected = process.env.SWITCHBOARD_LAB_MODEL
  return selected ? selected === `${provider}/${model}` : provider === 'lab'
}

export function isPiLabEndpoint(model: { api: string; baseUrl: string }) {
  return model.api === 'openai-completions' && /^http:\/\/127\.0\.0\.1:\d+(?:\/[\w-]+)*\/v1$/.test(model.baseUrl)
}

function loopback(address: string) {
  const url = URL.parse(address)
  return url?.hostname === '127.0.0.1' && (url.protocol === 'http:' || url.protocol === 'https:')
}

// Pi admits HTTP loopback models only. Pin Undici's HTTP route and bypass list
// so it cannot read a different proxy after the asynchronous session handoff.
export function piLoopbackNetwork(config: Network = { mode: 'system' }): Network | undefined {
  if (config.mode === 'direct') return { mode: 'direct' }
  if (config.mode === 'custom') return loopback(config.url) ? { ...config } : undefined
  const { HTTP_PROXY, http_proxy, HTTPS_PROXY, https_proxy, NO_PROXY, no_proxy } = process.env
  if ([HTTP_PROXY, http_proxy, HTTPS_PROXY, https_proxy].some(url => url && !loopback(url))) return
  const url = http_proxy ?? HTTP_PROXY
  return url ? { mode: 'custom', url, noProxy: no_proxy ?? NO_PROXY ?? '' } : { mode: 'direct' }
}
