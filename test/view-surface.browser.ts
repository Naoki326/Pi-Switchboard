import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { component } from './view-surface-page.ts'
import { hallFiles } from './artifact-hall.ts'
import { sha } from './artifact-baseline.ts'

const archive = process.env.ARTIFACT_ARCHIVE
function references() {
  if (!archive) return []
  const data = JSON.parse(readFileSync(archive, 'utf8'))
  const work = data.works.find((w: { schema: string }) => w.schema === 'director.cut.v1')
  const frames: { src: string }[] = work.versions[0].sections.find((s: { id: string }) => s.id === 'shot13').images
  assert.equal(frames.length, 4)
  return frames.map(({ src }) => {
    const uri = data.assets[src]
    assert.ok(uri.startsWith('data:image/webp;base64,'))
    const bytes = Buffer.from(uri.split(',')[1], 'base64')
    assert.equal('asset:' + sha(bytes).slice(0, 18), src)
    return bytes
  })
}

const script = `
import { createRoot } from 'react-dom/client'
import { Surface } from './web/views/Surface.tsx'
const root = createRoot(document.querySelector('main'))
window.draw = (tree, ids) => root.render(<Surface tree={tree} assetIds={ids} assetUrl={id => id}
  onEvent={(event, native) => {
    if (!(native instanceof Event) || !native.isTrusted) throw Error('native event required')
    document.body.dataset.event = JSON.stringify(event)
  }} />)
`

declare global {
  interface Window { draw: (tree: unknown, ids: string[]) => void }
}

const image = (assetId: string) => ({ kind: 'image', key: assetId, assetId, alt: assetId })
const grid = (ids: string[]) => ({ kind: 'grid', key: 'pair', children: ids.map(image) })
const stack = (...children: unknown[]) => ({ kind: 'stack', key: 'root', children })

for (const mode of ['frames', 'pair']) test(`isolated ${mode} on desktop and touch`, { timeout: 60000 }, async t => {
  const assets = new Map<string, Buffer>()
  let source = ''
  if (mode === 'frames') {
    if (!archive) return t.skip('set ARTIFACT_ARCHIVE to check real reference frames')
    references().forEach((bytes, i) => assets.set(`frame${i}.webp`, bytes))
  } else {
    const hall = hallFiles()
    for (const side of ['desktop', 'phone']) assets.set(side + '.png', hall.get(`deliverables/hall/${side}-03-walk.png`)!)
    source = hall.get('web/hall-motion.ts')!.toString()
  }
  const ids = [...assets.keys()]
  const app = await component(script, assets)
  t.after(app.close)
  mkdirSync('.scratch/AR-17', { recursive: true })
  for (const width of [1440, 390, 320, 1360]) {
    const page = await app.open(width)
    const draw = (tree: unknown) => page.evaluate(({ tree, ids }) => window.draw(tree, ids), { tree, ids: [...ids, 'broken'] })
    const press = async (name: string) => {
      const button = page.getByRole('button', { name, exact: true })
      if (width < 500) await button.tap()
      else await button.click()
    }
    const expectEvent = async (event: object) => {
      assert.deepEqual(JSON.parse((await page.locator('body').getAttribute('data-event'))!), event)
    }
    const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    const checkImage = async (id: string) => {
      const img = page.getByAltText(id, { exact: true })
      await img.scrollIntoViewIfNeeded()
      assert.ok(await img.evaluate(async node => {
        if (!(node instanceof HTMLImageElement)) return false
        await node.decode()
        return node.naturalWidth > 0 && node.clientWidth > 0 && getComputedStyle(node).objectFit === 'contain'
      }))
    }
    if (mode === 'frames') {
      const frame = (index: number) => stack({ kind: 'row', key: 'controls', children: ids.map((_, i) =>
        ({ kind: 'button', key: 'pick' + i, label: String(i), selected: i === index })) },
        { kind: 'range', key: 'time', label: '时间轴', min: 0, max: 3, value: index }, image(ids[index]))
      await draw(frame(0))
      await checkImage(ids[0])
      await page.keyboard.press('Tab')
      await page.keyboard.press('Tab')
      await page.keyboard.press('Enter')
      await expectEvent({ type: 'select', key: 'pick1' })
      await draw(frame(1))
      await checkImage(ids[1])
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), '1')
      await page.getByRole('slider').press('ArrowRight')
      await expectEvent({ type: 'input', key: 'time', value: 2 })
      await draw(frame(2))
      await checkImage(ids[2])
      await press('3')
      await expectEvent({ type: 'select', key: 'pick3' })
      await draw(frame(3))
      await checkImage(ids[3])
    } else {
      await draw(stack(grid(ids), { kind: 'code', key: 'source', text: source, line: 150 }))
      for (const id of ids) await checkImage(id)
      await page.evaluate(() => scrollTo(0, 0))
    }
    await fits()
    await page.screenshot({ path: `.scratch/AR-17/${mode}-${width}.png` })
    const selected = mode === 'frames' ? ids[3] : ids[0]
    await press(selected)
    assert.ok(await page.getByAltText(selected).evaluate(el => el.clientWidth > el.parentElement!.parentElement!.clientWidth))
    await fits()
    await press(selected)
    if (width < 500) {
      await page.setViewportSize({ width: 844, height: width })
      await fits()
      await page.setViewportSize({ width, height: 844 })
    }
    if (mode === 'pair') {
      const current = page.locator('[aria-current=true] code')
      assert.equal(await current.textContent(), source.split('\n')[149])
      await press('第 150 行')
      await expectEvent({ type: 'select', key: 'source', value: 150 })
      const long = 'x'.repeat(50000) + '<script>throw 1</script>'
      await draw(stack(grid(ids), { kind: 'text', key: 'spacer', text: '行\n'.repeat(100) },
        { kind: 'code', key: 'source', text: 'a\n'.repeat(5000) + long, line: 5001 }))
      await page.getByRole('button', { name: '第 5001 行' }).scrollIntoViewIfNeeded()
      await page.locator('img').first().waitFor({ state: 'detached' })
      assert.ok(await current.textContent() === long)
      await fits()
      await press('上一页')
      await press('第 4901 行')
      await expectEvent({ type: 'select', key: 'source', value: 4901 })
      await page.evaluate(() => scrollTo(0, 0))
      await checkImage(ids[0])
      await draw(stack(image('broken'), { kind: 'table', key: 't', columns: ['列'], rows: [['<img src=x>']] }))
      await page.getByText('图片不可用 · broken').waitFor()
      assert.equal(await page.getByRole('cell').textContent(), '<img src=x>')
      assert.equal(await page.locator('img').count(), 0)
      await page.screenshot({ path: `.scratch/AR-17/fallback-${width}.png` })
    }
    await page.close()
  }
  assert.deepEqual(app.errors, [])
})
