// Stdin of the managed Pi bash tool. No browser port or project dependencies.
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { createHash } = require('node:crypto')
const { EventEmitter, once } = require('node:events')
const { mkdtempSync, readFileSync, rmSync } = require('node:fs')
const { resolve } = require('node:path')
const { pathToFileURL } = require('node:url')

async function download() {
  assert.equal(process.argv[1], '-', '仅作工作区命令的标准输入')
  const chrome = process.env.CHROME
  assert.ok(chrome, '缺少工作区浏览器 CHROME')
  const profile = mkdtempSync(resolve('.chrome-'))
  // Both Bubblewrap and AppContainer provide an outer offline sandbox.
  const flags = process.platform === 'win32' || chrome === '/runtime/browser/chrome' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []
  const browser = spawn(chrome, [...flags, '--user-data-dir=' + profile, '--headless', '--disable-background-networking',
    '--disable-gpu', '--in-process-gpu', '--single-process', '--browser-subprocess-path=' + chrome,
    '--remote-debugging-pipe', 'about:blank'], {
    stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], timeout: 10000,
    env: { ...process.platform === 'win32' && process.env, HOME: profile, TMPDIR: profile },
  })
  const closed = once(browser, 'close')
  let errors = ''
  browser.stderr.on('data', b => { errors += b })
  const events = new EventEmitter()
  let buffer = ''
  browser.stdio[4].setEncoding('utf8').on('data', chunk => {
    const packets = (buffer + chunk).split('\0')
    buffer = packets.pop()
    for (const packet of packets) {
      const message = JSON.parse(packet)
      events.emit(message.id || message.method, message)
    }
  })
  let id = 0
  async function send(method, params = {}, sessionId) {
    const reply = once(events, ++id)
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0')
    const [message] = await reply
    if (message.error) throw Error(method + ': ' + message.error.message)
    return message.result
  }
  async function click() {
    const { product } = await send('Browser.getVersion')
    await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: process.cwd(), eventsEnabled: true })
    const { targetInfos } = await send('Target.getTargets')
    const { targetId } = targetInfos.find(t => t.type === 'page')
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
    const page = (method, params) => send(method, params, sessionId)
    await page('Page.enable')
    // File loads default to text/plain here. Serve the three original files with their MIME types, entirely on the pipe.
    const files = new Map(['index.html', 'data.js', 'click.js'].map(name => [pathToFileURL(name).href, name]))
    events.on('Fetch.requestPaused', async ({ params: { requestId, request } }) => {
      const file = files.get(request.url)
      if (!file) return page('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
      const value = file.endsWith('.html') ? 'text/html' : 'text/javascript'
      await page('Fetch.fulfillRequest', { requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value }], body: readFileSync(file, 'base64') })
    })
    await page('Fetch.enable')
    const loaded = once(events, 'Page.loadEventFired')
    await page('Page.navigate', { url: pathToFileURL('index.html').href })
    await loaded
    const content = await page('Runtime.evaluate', { expression: 'document.contentType + ":" + typeof label' })
    assert.equal(content.result.value, 'text/html:string')
    const started = once(events, 'Browser.downloadWillBegin')
    const completed = new Promise(resolve => events.on('Browser.downloadProgress', ({ params }) => {
      if (params.state !== 'inProgress') resolve(params)
    }))
    for (const type of ['mousePressed', 'mouseReleased']) {
      await page('Input.dispatchMouseEvent', { type, button: 'left', x: 20, y: 20, clickCount: 1 })
    }
    const [{ params }] = await started
    assert.equal(params.suggestedFilename, 'click.csv')
    const result = await completed
    assert.equal(result.guid, params.guid)
    assert.equal(result.state, 'completed')
    const { result: { value } } = await page('Runtime.evaluate', { expression: 'document.querySelector("a").textContent' })
    return { chrome: product, pid: browser.pid, click: value, sha: createHash('sha256').update(readFileSync('click.csv')).digest('hex') }
  }
  try {
    const receipt = await Promise.race([click(), closed.then(([code]) => { throw Error(errors || '浏览器提前退出 ' + code) })])
    browser.stdio[3].write(JSON.stringify({ id: ++id, method: 'Browser.close' }) + '\0')
    assert.deepEqual(await closed, [0, null])
    return receipt
  } finally {
    if (browser.exitCode === null && !browser.signalCode) browser.kill()
    await closed
    rmSync(profile, { recursive: true, force: true })
  }
}
download().then(receipt => console.log(JSON.stringify(receipt)))
