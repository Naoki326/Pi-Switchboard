import assert from 'node:assert/strict'
import test from 'node:test'
import { component } from './view-surface-page.ts'

const script = `
import { createRoot } from 'react-dom/client'
import { MindMapView } from './web/MindMapView.tsx'
const root = createRoot(document.querySelector('main'))
const tree = { name: 'A', depth: 1, children: [{ name: 'B', children: [{ name: 'C', children: [] }] }] }
const open = document.createElement('button')
open.textContent = '打开'
open.onclick = () => root.render(<div className="mm-embedded">
  <MindMapView root={tree} runId="sample"/><div style={{height: '150vh'}}/>
</div>)
document.body.prepend(open)
`

test('导图首次可点时展开，旋转后仍保留子节点', async t => {
  const app = await component(script)
  t.after(app.close)
  const page = await app.open(390)
  await page.evaluate(async () => {
    document.querySelector('button')!.click()
    const frame = () => new Promise(requestAnimationFrame)
    for (let i = 0; i < 60; i++) {
      await frame()
      const toggle = document.querySelector<HTMLButtonElement>('[aria-label="展开B"]')
      if (!toggle || toggle.disabled) continue
      const b = toggle.getBoundingClientRect()
      if (!toggle.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2))) continue
      toggle.click()
      return
    }
    throw Error('展开按钮不可点')
  })
  const child = page.getByRole('button', { name: 'C', exact: true })
  for (const [width, height] of [[390, 844], [844, 390], [390, 844]]) {
    await page.setViewportSize({ width, height })
    await child.click({ trial: true })
    assert.equal(await page.locator('.mm-toggle').getAttribute('aria-expanded'), 'true')
  }
  assert.deepEqual(app.errors, [])
})

test('内嵌导图空白处单指纵滑滚动正文，横滑平移，双指缩放', async t => {
  const app = await component(script)
  t.after(app.close)
  const page = await app.open(390)
  await page.getByText('打开').tap()
  const canvas = page.locator('.mm-canvas')
  const cdp = await page.context().newCDPSession(page)
  const rect = (await canvas.boundingBox())!
  const x = rect.x + rect.width / 2, y = rect.y + 110
  const swipe = async (dx: number, dy: number, pinch = false) => {
    for (let i = 0; i <= 5; i++) {
      const touchPoints = [{ x: x + i * dx, y: y + i * dy }]
      if (pinch) touchPoints.push({ x, y: y + 40 - i * dy })
      await cdp.send('Input.dispatchTouchEvent', { type: i ? 'touchMove' : 'touchStart', touchPoints })
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  }
  const root = page.getByRole('button', { name: 'A', exact: true })
  const before = (await root.boundingBox())!
  await swipe(12, 0)
  assert.ok((await root.boundingBox())!.x > before.x + 30)
  await swipe(0, -8, true)
  assert.ok((await root.boundingBox())!.width > before.width * 1.5)
  assert.equal(await page.evaluate(() => scrollY), 0)
  const mapY = () => canvas.evaluate(el => el.querySelector('.mm-root')!.getBoundingClientRect().y - el.getBoundingClientRect().y)
  const top = await mapY()
  await swipe(0, -15)
  await page.waitForFunction(() => scrollY > 20)
  assert.equal(await mapY(), top)
  assert.deepEqual(app.errors, [])
})
