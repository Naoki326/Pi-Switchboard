import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
const out = fileURLToPath(new URL('.',import.meta.url))
const entry = JSON.parse(readFileSync(join(out,'entry.json')))
const { url, source, reference, mail, root } = entry
const { chromium } = createRequire(join(root,'package.json'))('playwright-core')
const api = async path => {
  const r = await fetch(new URL('/api'+path,url)); assert.ok(r.ok); return r.json()
}
const version = v => api(`/artifacts/${v.artifactId}/versions/${v.versionId}`)
const text = v => v.draft.sections[0].blocks[0].text
const input = readFileSync(join(root,'docs/evidence/artifact-reader/AR-18/reopen-b7.csv'),'utf8')
const old = '591 · 277.80000001192093\n621 · 224.69999998807907'
const expected = 'new · 300\n591 · 277.80000001192093'
const browser = await chromium.launch({executablePath:process.env.CHROME})
try {
  const page = await browser.newPage({viewport:{width:1440,height:960}})
  page.setDefaultTimeout(5500)
  const shot = name => page.screenshot({path:join(out,name+'.png')})
  const citation = page.locator('.cite-plate').filter({hasText:'621 ·'}).first()
  const rows = page.locator('[data-block="text"]')
  await page.goto(url)
  await citation.waitFor()
  await page.getByText(mail.question,{exact:true}).first().waitFor()
  await shot('mail')
  await citation.click()
  await page.locator('mark').filter({hasText:'621 ·'}).waitFor()
  assert.equal(await rows.innerText(),old)
  const oldUrl = page.url()
  await page.getByLabel('新增行号').fill('new')
  await page.getByLabel('恢复耗时').fill('300')
  await shot('old')
  await page.getByRole('button',{name:'在副本加一行'}).click()
  await page.getByText('原行 621 已移出榜单').waitFor()
  assert.equal(await rows.innerText(),expected)
  const newUrl = page.url()
  await shot('new')
  const next = await version({artifactId:source.artifactId,versionId:newUrl.split('/').at(-1)})
  assert.equal(next.parentVersionId,reference.versionId)
  assert.equal(next.report.removed,'621')
  assert.equal(text(next),expected)
  const inbox = await api('/mail')
  assert.deepEqual(inbox,[mail])
  assert.equal(text(await version(source)),input)
  const original = await version(reference)
  assert.equal(original.report.rule,'slowest')
  assert.equal(text(original),old)
  await page.goto(url)
  await citation.click()
  await page.locator('mark').filter({hasText:'621 ·'}).waitFor()
  assert.equal(await rows.innerText(),old)
  writeFileSync(join(out,'evidence.json'), JSON.stringify({checkedAt:new Date(),url,oldUrl,newUrl,mailUnchanged:inbox[0],sourceUnchangedSHA256:createHash('sha256').update(input).digest('hex'),original:text(original),newRanking:text(next),removed:next.report.removed,parent:next.parentVersionId},null,2)+'\n')
  console.log(url,oldUrl,newUrl,expected)
} finally { await browser.close() }
