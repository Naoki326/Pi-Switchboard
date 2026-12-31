// Neither the document nor the worker bootstrap contains any package bytes.
export const runner = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' blob:; worker-src blob:; connect-src 'none'; base-uri 'none'; form-action 'none'">
<script>
function compute() {
  self.onmessage = ({ ports: [port] }) => {
    self.onmessage = null
    const send = port.postMessage.bind(port)
    const stringify = JSON.stringify
    const encoder = new TextEncoder()
    const encode = encoder.encode.bind(encoder)
    if (self.origin !== 'null') return send({type:'error', data:'unsupported'})
    // The inherited policy permits the bootstrap Blob. Do not expose a second worker or a public output channel.
    for (const name of ['Worker','SharedWorker','importScripts','BroadcastChannel','postMessage','WebTransport','WebSocket','XMLHttpRequest','EventSource','fetch','indexedDB','caches']) {
      for (let owner = self; owner; owner = Object.getPrototypeOf(owner)) {
        if (Object.hasOwn(owner, name)) Object.defineProperty(owner, name, { value: undefined, configurable: false, writable: false })
      }
    }
    Object.defineProperty(URL, 'createObjectURL', { value: undefined, configurable: false, writable: false })
    let view
    const getter = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'data').get
    const read = getter.call.bind(getter)
    port.onmessage = async event => {
      try {
        const {type, source, payload} = read(event)
        if (type === 'dispose') {
          await view?.dispose()
          return send({type:'disposed'})
        }
        const input = JSON.parse(payload)
        if (type === 'mount') {
          view = await import(source)
          if (typeof view.mount !== 'function' || typeof view.update !== 'function' || typeof view.dispose !== 'function') throw Error()
        }
        const data = stringify(await (type === 'mount' ? view.mount(input) : view.update(input)))
        if (typeof data !== 'string' || data.length > 262144 || encode(data).length > 262144) return send({type:'error', data:'limit'})
        send({type:'result', data})
      } catch { send({type:'error'}) }
    }
    send({type:'ready'})
  }
}
window.onmessage = event => {
  if (event.source !== parent || event.ports.length !== 1 || event.data?.api !== 1 || event.data.type !== 'connect') return
  window.onmessage = null
  const {id, api} = event.data
  const [host] = event.ports
  const {port1, port2} = new MessageChannel()
  let worker, moduleURL, deadline, n = 0
  function releaseModule() {
    if (moduleURL) URL.revokeObjectURL(moduleURL)
    moduleURL = undefined
  }
  function stop() {
    clearTimeout(deadline)
    window.onpagehide = host.onmessage = port1.onmessage = null
    if (worker) {
      worker.onerror = worker.onmessage = null
      worker.terminate()
    }
    releaseModule()
    port1.close()
    host.postMessage({id, api, n, type:'released'})
    host.close()
  }
  window.onpagehide = stop
  function fail(data) {
    host.postMessage({id, api, n, type:'error', data})
    stop()
  }
  try {
    if (window.origin !== 'null') throw Error()
    const url = URL.createObjectURL(new Blob(['(', compute.toString(), ')()'], {type:'text/javascript'}))
    try { worker = new Worker(url) } finally { URL.revokeObjectURL(url) }
    worker.onerror = e => { e.preventDefault(); fail('compute') }
    worker.onmessage = () => fail('compute')
    port1.onmessage = ({data: {type, data}}) => {
      releaseModule()
      host.postMessage({id, api, n, type, data})
      if (type === 'disposed' || type === 'error') stop()
    }
    host.onmessage = ({data: msg}) => {
      if (msg.id !== id || msg.api !== api || msg.n !== ++n) return fail('protocol')
      if (msg.type === 'stop') return stop()
      if (msg.type === 'dispose') deadline = setTimeout(stop, 80)
      if (msg.type === 'mount') {
        moduleURL = URL.createObjectURL(new Blob([msg.source], {type:'text/javascript'}))
        msg.source = moduleURL
      }
      port1.postMessage(msg)
    }
    worker.postMessage(null, [port2])
  } catch { fail('unsupported') }
}
</script>`
