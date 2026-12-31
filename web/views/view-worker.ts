import './worker-dispose.ts'
import { EvalFlags, QuickJS, type JSValueHandle } from 'quickjs-wasi'
import wasm from 'quickjs-wasi/quickjs.wasm'

// One VM per worker. No module loader, host callbacks or browser objects enter the VM.
self.onmessage = async ({ ports: [port] }) => {
  self.onmessage = null
  let deadline = Infinity
  const expired = () => performance.now() >= deadline
  try {
    if (self.origin !== 'null') throw Error()
    const vm = await QuickJS.create({ wasm, memoryLimit: 16 * 1024 * 1024, interruptHandler: expired })
    const invoke = vm.evalCode(`(({parse, stringify}) => async (view, method, input) => {
      if (method === 'dispose') return void await view.dispose()
      return stringify(await view[method](parse(input)))
    })(JSON)`)
    let view: JSValueHandle

    async function settle(promise: JSValueHandle) {
      vm.executePendingJobs()
      if (expired() || promise.promiseState === 0) throw Error('timeout')
      const result = await vm.resolvePromise(promise)
      if ('error' in result) throw Error('compute')
      return result.value
    }

    const pages: string[] = []
    port.onmessage = async ({ data: { type, source, payload } }) => {
      if (type === 'page') { pages.push(payload); return }
      deadline = performance.now() + 100
      try {
        if (type === 'mount') {
          using module = vm.evalCode(source, 'view.js', EvalFlags.TYPE_MODULE)
          view = await settle(module)
          for (const method of ['mount', 'update', 'dispose']) {
            using fn = view.getProp(method)
            if (!fn.isFunction) throw Error('compute')
          }
        }
        using method = vm.newString(type)
        using input = vm.newString(pages.length ? pages.join('') + payload : payload ?? '')
        pages.length = 0
        using pending = vm.callFunction(invoke, vm.undefined, view, method, input)
        using result = await settle(pending)
        if (type === 'dispose') return port.postMessage({ type: 'disposed' })
        if (!result.isString) throw Error('compute')
        const data = result.toString()
        if (data.length > 262144 || new TextEncoder().encode(data).length > 262144) {
          return port.postMessage({ type: 'error', data: 'limit' })
        }
        port.postMessage({ type: 'result', data })
      } catch (error) {
        const timeout = expired() || (error instanceof Error && error.message === 'timeout')
        port.postMessage({ type: 'error', data: timeout ? 'timeout' : 'compute' })
      }
    }
    port.postMessage({ type: 'ready' })
  } catch { port.postMessage({ type: 'error', data: 'unsupported' }) }
}
