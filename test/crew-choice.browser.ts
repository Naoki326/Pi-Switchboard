import test from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { calls, launch } from './fixture.ts'

for (const width of [1360, 360]) test(`临时改组只影响这一次交办，重新进入项目仍选常用组 · ${width}`, { timeout: 40000 }, async t => {
  const app = await launch()
  t.after(app.close)
  const { id } = await app.request('/projects', { path: app.project })
  for (const name of ['林序', '苏简', '方砚']) {
    await app.request('/agents', { name, role: '协作成员', model: 'scout', provider: 'lab' })
  }
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width, height: 820 } })
  page.setDefaultTimeout(5000)
  await page.goto(app.url + '/#agents')
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  const select = (name: string) => page.getByRole('combobox', { name, exact: true })
  for (const [name, lead] of [['剧本组', '林序'], ['代码组', '方砚']]) {
    await click('新建团队')
    await page.getByLabel('团队名称').fill(name)
    await select('团队负责人').selectOption({ label: lead })
    if (lead === '林序') {
      await page.getByRole('checkbox', { name: '苏简' }).check()
      await page.getByLabel('苏简 的组内职责').fill('独立编审')
      await page.getByLabel('协作习惯').fill('核对本次稿件')
    }
    await click('保存团队')
    await page.getByRole('heading', { name, exact: true }).waitFor()
  }
  await click('剧本组')
  await page.getByText('组内职责：独立编审').waitFor()
  assert.equal(await page.getByRole('button', { name: '查看 方砚 详情' }).count(), 0)
  await click('交代工作')
  await select('项目').selectOption(String(id))
  const crew = select('执行团队')
  await crew.selectOption({ label: '剧本组' })
  await click('设为项目常用')
  await page.getByRole('button', { name: '取消项目常用' }).waitFor()
  await crew.selectOption({ label: '代码组' })
  assert.deepEqual(await select('执行者').locator('option').allTextContents(), ['方砚 · lab / scout'])
  await page.getByLabel('工作目标').fill('修复中断')
  await click('仅记录')
  await page.waitForURL(/#desk\/\d+$/)
  await page.getByRole('region', { name: '工作责任' }).getByText('交办团队 · 代码组', { exact: true }).waitFor()
  await page.reload()
  await page.getByText('交办团队 · 代码组', { exact: true }).waitFor()
  await click('交代工作')
  await page.getByText('协作习惯：核对本次稿件').waitFor()
  assert.equal(await crew.locator('option:checked').innerText(), '剧本组（项目常用）')
  assert.equal(await select('执行者').locator('option:checked').innerText(), '林序 · lab / scout')
  await select('项目').selectOption('new')
  await page.getByLabel('工作目录').fill(app.project)
  await page.getByLabel('工作目标').fill('重复选择已有目录')
  await click('仅记录')
  await page.getByText('协作习惯：核对本次稿件').waitFor()
  assert.equal(await select('项目').inputValue(), String(id))
  assert.equal(await page.getByLabel('工作目标').inputValue(), '重复选择已有目录')
  assert.equal((await app.request('/tasks')).length, 1)
  assert.deepEqual(calls(app.dir), [])
})
