import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { loadavg } from 'node:os'
import type { Page } from 'playwright-core'
import { sha } from './artifact-baseline.ts'

async function instrument({ page, label, hash }: { page: Page; label: string; hash: string }) {
  const cdp = await page.context().newCDPSession(page)
  const entry = await page.request.get(new URL('/app.js', page.url()).href)
  assert.equal(sha(await entry.body()), hash)
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.name))
  page.on('response', r => { if (r.status() >= 400) errors.push(String(r.status())) })
  await page.evaluate(() => {
    const stats = { messages: 0, long: 0 }
    Object.assign(window, { stats })
    new PerformanceObserver(l => stats.long += l.getEntries().length).observe({ type: 'longtask' })
    const send = MessagePort.prototype.postMessage
    MessagePort.prototype.postMessage = function (msg, options = []) {
      if (msg?.api === 1) stats.messages++
      return Reflect.apply(send, this, [msg, options])
    }
  })
  return { page, label, hash, cdp, errors }
}

async function exercise(page: Page) {
  return page.evaluate(async () => {
    const stats = Reflect.get(window, 'stats')
    const before = { ...stats }
    const start = performance.now()
    async function hit(selector: string, text: string) {
      while (performance.now() - start < 5000) {
        const button = Array.from(document.querySelectorAll<HTMLButtonElement>(selector)).find(b => b.textContent === text)
        if (button && !button.disabled) {
          const r = button.getBoundingClientRect()
          if (r.height && button.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))) return button
          if (r.height) button.scrollIntoView({ block: 'center' })
        }
        await new Promise(requestAnimationFrame)
      }
      throw Error(selector + ':' + text)
    }
    const tab = await hit('.reader-views button', 'first')
    const begin = performance.now()
    tab.click()
    await hit('.view-surface button', '可操作')
    const open = performance.now() - begin
    const bad = await hit('.view-surface button', '非法树')
    const fault = performance.now()
    bad.click()
    await hit('.art-body:not([hidden]) input', '')
    const recover = performance.now() - fault
    while (document.querySelector('iframe') && performance.now() - fault < 1000) await new Promise(requestAnimationFrame)
    return { open, recover, frames: document.querySelectorAll('iframe').length, messages: stats.messages - before.messages, long: stats.long - before.long }
  })
}

export async function measure(sides: Parameters<typeof instrument>[0][], width: number, log: string) {
  const pages = await Promise.all(sides.map(instrument))
  const smoke = process.env.AR18_B7 === 'smoke'
  for (let round = 0; round < (smoke ? 1 : 5); round++) {
    for (let i = 0; i < (smoke ? 2 : 20); i++) {
      const order = (round + i) % 2 ? [...pages].reverse() : pages
      for (const cold of (round + i) % 2 ? [true, false] : [false, true]) {
        for (const { page, hash, label, cdp, errors } of order) {
          await page.bringToFront()
          await cdp.send('Network.setCacheDisabled', { cacheDisabled: cold })
          const sample = await exercise(page)
          const workers = page.workers().length
          appendFileSync(log, JSON.stringify({ width, hash, label, round, i, cold, ...sample, workers, errors, load: loadavg() }) + '\n')
          assert.deepEqual(errors, [])
          assert.equal(sample.frames, 0)
        }
      }
    }
    console.log(width, round)
  }
}
