import assert from 'node:assert/strict'
import test from 'node:test'
import type { Locator } from 'playwright-core'
import { hallFiles } from './artifact-hall.ts'
import { component } from './view-surface-page.ts'

const script = `
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Surface } from './web/views/Surface.tsx'
import { Panes } from './web/reader/Panes.tsx'
import { transition, startSession } from './web/reader/session.ts'
import './web/artifact.css'

function Preview({run}) {
  const [frame, pick] = useState('first')
  const tree = {kind:'stack', key:'preview', children:[
    {kind:'button', key:'first', label:'第一格', selected:frame === 'first'},
    {kind:'button', key:'second', label:'第二格', selected:frame === 'second'},
    {kind:'image', key:'still', assetId:frame, alt:run + ' ' + frame},
  ]}
  return <div className="art-page" data-run={run}>
    <Surface tree={tree} assetIds={['first','second']} assetUrl={id => run + '/' + id + '?taskId=1&digest=' + run}
      onEvent={(event,native) => {
        if (!native.isTrusted) throw Error('untrusted')
        document.body.dataset.events += run + ':' + event.key + ';'
        pick(event.key)
      }}/>
  </div>
}
function App() {
  const [session, set] = useState({...transition(startSession('old'), {type:'compare',runId:'new'}),layout:'main'})
  return <Panes session={session} dispatch={action => set(transition(session,action))}>
    <Preview run="old"/><Preview run="new"/>
  </Panes>
}
document.body.dataset.events = ''
createRoot(document.querySelector('main')).render(<App/>)
`

const old = 'old/first?taskId=1&digest=old'
const next = 'old/second?taskId=1&digest=old'
const other = 'new/first?taskId=1&digest=new'
const hall = hallFiles()
const phone = hall.get('deliverables/hall/phone-03-walk.png')!
const desktop = hall.get('deliverables/hall/desktop-03-walk.png')!

function decodedWidth(image: Locator) {
  return image.evaluate(async node => {
    if (!(node instanceof HTMLImageElement)) throw Error('expected image')
    await node.decode()
    return node.naturalWidth
  })
}

test('图片失败后仅手动重试原地址，换格、缩放和重试不串选段', { timeout: 30000 }, async t => {
  const files = new Map([[next, desktop], [other, desktop]])
  const app = await component(script, files)
  t.after(app.close)
  const page = await app.open(1440)
  const pane = page.locator('[data-run=old]')
  const retry = pane.getByRole('button', { name: /重试/ })
  await pane.getByText('图片不可用 · old first').waitFor()
  const requests: string[] = []
  page.on('request', request => {
    const path = request.url().slice(page.url().length)
    if (path.startsWith('old/')) requests.push(path)
  })
  assert.equal(await retry.count(), 1)
  files.set(old, Buffer.from('not a PNG'))
  await retry.click()
  await retry.waitFor()
  assert.deepEqual(requests, [old])
  files.set(old, phone)
  await retry.press('Enter')
  const image = pane.locator('img')
  const width = () => decodedWidth(image)
  assert.equal(await width(), phone.readUInt32BE(16))
  await image.click()
  assert.equal(await page.locator('body').getAttribute('data-events'), '')
  await pane.getByText('第二格').click()
  await pane.getByAltText('old second').waitFor()
  assert.equal(await width(), desktop.readUInt32BE(16))
  assert.deepEqual(requests, [old, old, next])
  assert.equal(await pane.getByRole('button', { name: 'old second' }).getAttribute('aria-pressed'), 'false')
  await pane.getByText('第一格').click()
  await pane.getByAltText('old first').waitFor()
  assert.equal(await width(), phone.readUInt32BE(16))
  assert.equal(await page.locator('body').getAttribute('data-events'), 'old:second;old:first;')
  assert.deepEqual(app.errors, [])
})

test('可见格换源时首帧即指向新图，不空等下一次滚动观测', { timeout: 30000 }, async t => {
  const app = await component(script, new Map([[old, phone], [next, desktop], [other, desktop]]))
  t.after(app.close)
  const page = await app.open(390)
  const pane = page.locator('[data-run=old]')
  assert.equal(await decodedWidth(pane.getByAltText('old first')), phone.readUInt32BE(16))
  const change = pane.getByText('第二格')
  await change.evaluate(button => {
    const observer = new MutationObserver(() => {
      if (button.getAttribute('aria-pressed') !== 'true') return
      observer.disconnect()
      requestAnimationFrame(() => {
        const image = document.querySelector<HTMLImageElement>('[data-run=old] img')
        document.body.setAttribute('data-frame', image?.alt ?? 'empty')
      })
    })
    observer.observe(button, { attributeFilter: ['aria-pressed'] })
  })
  await change.tap()
  await page.locator('body[data-frame]').waitFor()
  assert.equal(await page.locator('body').getAttribute('data-frame'), 'old second')
  assert.equal(await decodedWidth(pane.getByAltText('old second')), desktop.readUInt32BE(16))
  assert.equal(await page.locator('img').count(), 1)
  assert.deepEqual(app.errors, [])
})

test('手机对读只加载可见窗，切换与横转时图片仍对应各自交付', { timeout: 30000 }, async t => {
  const app = await component(script, new Map([[old, phone], [other, desktop]]))
  t.after(app.close)
  const page = await app.open(390)
  const loaded = (alt: string) => decodedWidth(page.getByAltText(alt))
  assert.equal(await loaded('old first'), phone.readUInt32BE(16))
  assert.equal(await page.locator('img').count(), 1)
  assert.equal(await page.evaluate(path => performance.getEntriesByName(new URL(path, location.href).href).length, other), 0)
  await page.getByRole('button', { name: /副窗/ }).tap()
  assert.equal(await loaded('new first'), desktop.readUInt32BE(16))
  await page.getByAltText('old first').waitFor({ state: 'detached' })
  await page.setViewportSize({ width: 844, height: 390 })
  assert.equal(await loaded('old first'), phone.readUInt32BE(16))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByAltText('old first').waitFor({ state: 'detached' })
  await page.getByRole('button', { name: /主窗/ }).tap()
  assert.equal(await loaded('old first'), phone.readUInt32BE(16))
  await page.getByAltText('new first').waitFor({ state: 'detached' })
  assert.equal(await page.locator('body').getAttribute('data-events'), '')
  assert.deepEqual(app.errors, [])
})
