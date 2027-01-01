import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { baseline, sha } from './artifact-baseline.ts'

const project = process.env.LEGACY_DIRECTOR_PROJECT
test('导演审片室：两次历史交付按原镜选段，不补画格、不改稿件', {
  skip: !project || !process.env.ARTIFACT_SAMPLES, timeout: 60000,
}, async t => {
  const app = await baseline()
  t.after(app.close)
  const db = new DatabaseSync(join(app.dir, 'board.sqlite'))
  t.after(() => db.close())
  await app.request('/projects', { name: '样本项目', path: app.project })
  db.exec('INSERT INTO run_resources SELECT id,1,1,1,NULL FROM runs WHERE taskId=8')
  db.exec('UPDATE tasks SET projectId=1 WHERE id=8')
  db.prepare('UPDATE runs SET cwd=? WHERE taskId=8').run(app.project)
  const folder = join(app.project, 'artifact-views')
  mkdirSync(join(folder, 'director'), { recursive: true })
  for (const f of ['index.json', 'director/manifest.json', 'director/main.js'])
    copyFileSync(join(project!, 'artifact-views', f), join(folder, f))
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const shots = app.rows.filter(r => r.taskId === 8)
  assert.equal(shots.length, 2)
  for (const width of [390, 1440, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: true })
    page.setDefaultTimeout(5000)
    for (const { id, output } of shots) {
      await page.goto(app.url + '/#desk/8/' + id)
      await page.locator('.art-site').getByText('打开阅览器').tap()
      const pane = page.locator(`.art-page[data-run="${id}"]`)
      await pane.locator('.reader-views').getByText('导演审片室').tap()
      const plugin = pane.getByRole('region', { name: '导演审片室' })
      await plugin.getByText(/原交付未提供底稿和画格/).waitFor()
      assert.equal(await plugin.getByRole('button', { name: /^第 \d+ 镜$/ }).count(), 13)
      const { sections, digest } = await app.request('/runs/' + id + '/artifact')
      assert.equal(digest, sha(output))
      const parent = sections.find((s: { title: string }) => s.title === 'play')
      for (const i of [12, 13]) {
        await plugin.getByRole('button', { name: '第 ' + i + ' 镜', exact: true }).tap()
        const target = sections.find((s: { parentId: string; title: string }) => s.parentId === parent.id && s.title === '[' + (i - 1) + ']')
        await page.locator(`.art-actions[data-section="${target.id}"]`).waitFor()
        const text = await plugin.innerText()
        assert.ok(text.includes(JSON.parse(output).play[i - 1]))
      }
      assert.equal(await plugin.locator('img').count(), 0)
      await pane.locator('.reader-views').getByText('正文').tap()
      await page.getByRole('button', { name: '关闭阅览器' }).tap()
      assert.equal(sha(String(db.prepare('SELECT output FROM runs WHERE id=?').get(id)?.output)), digest)
    }
    await page.close()
  }
})
