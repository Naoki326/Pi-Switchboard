// Only the fixed host bundle becomes a Worker. Project source travels as data over port1.
export const runner = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval'; worker-src blob:; connect-src 'none'; base-uri 'none'; form-action 'none'">
<script>
window.onmessage = event => {
  if (event.source !== parent || event.ports.length !== 1 || event.data?.api !== 1 || event.data.type !== 'connect') return
  window.onmessage = null
  const {id, api, runtime} = event.data
  const [host] = event.ports
  const {port1, port2} = new MessageChannel()
  let worker, deadline, n = 0
  function stop() {
    clearTimeout(deadline)
    window.onpagehide = host.onmessage = port1.onmessage = null
    if (worker) {
      worker.onerror = worker.onmessage = null
      worker.terminate()
    }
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
    const url = URL.createObjectURL(runtime)
    try { worker = new Worker(url) } finally { URL.revokeObjectURL(url) }
    worker.onerror = e => { e.preventDefault(); fail('compute') }
    worker.onmessage = () => fail('compute')
    port1.onmessage = ({data: {type, data}}) => {
      host.postMessage({id, api, n, type, data})
      if (type === 'disposed' || type === 'error') stop()
    }
    host.onmessage = ({data: msg}) => {
      if (msg.id !== id || msg.api !== api || msg.n !== ++n) return fail('protocol')
      if (msg.type === 'stop') return stop()
      if (msg.type === 'dispose') deadline = setTimeout(stop, 80)
      port1.postMessage(msg)
    }
    worker.postMessage(null, [port2])
  } catch {
    port2.close()
    fail('unsupported')
  }
}
</script>`
