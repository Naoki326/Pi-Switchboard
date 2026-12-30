// Run inside the development copy after its offline build, not on the host.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { chromium } from 'playwright-core'
import { launch } from './fixture.ts'

const type = execFileSync('stat', ['-f', '-c', '%T', '.'], { encoding: 'utf8' }).trim()
assert.equal(type, 'overlayfs')
for (const path of ['.git', '/history', '/mnt/c', 'draft.txt', 'later.txt', 'probe.txt']) assert.ok(!existsSync(path), path)
assert.equal(process.env.SWITCHBOARD_DIR, undefined)
const interfaces = Object.keys(networkInterfaces())
assert.deepEqual(interfaces, ['lo'])
const app = await launch()
try {
  const browser = await chromium.launch({ executablePath: process.env.CHROME })
  try {
    const page = await browser.newPage({ viewport: { width: 1080, height: 720 }, locale: 'zh-CN' })
    await page.goto(app.url)
    await page.getByRole('heading', { name: '今日工作安排', exact: true }).waitFor()
    await page.getByText(process.argv[2], { exact: true }).waitFor()
    await page.getByRole('button', { name: '交代工作' }).click()
    await page.getByLabel('工作目标').fill('核对并行开发与复核的结果')
    await page.getByRole('button', { name: '取消', exact: true }).click()
    await page.screenshot({ path: 'evidence/today.png' })
    console.log(type, interfaces.join(','), browser.version(), '今日工作安排', process.argv[2])
  } finally { await browser.close() }
} finally { await app.close() }
