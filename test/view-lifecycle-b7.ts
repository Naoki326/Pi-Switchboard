import { appendFileSync } from 'node:fs'
import type { Page } from 'playwright-core'

export async function measure(page: Page, width: number, hash: string) {
  const cdp = await page.context().newCDPSession(page)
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
  for (let round = 0; round < 5; round++) for (let i = 0; i < 20; i++) for (const cold of (round + i) % 2 ? [true, false] : [false, true]) {
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: cold })
    const sample = await page.evaluate(async () => {
      const stats = Reflect.get(window, 'stats')
      const before = { ...stats }
      const start = performance.now()
      async function hit(selector: string, text: string) {
        while (performance.now() - start < 5000) {
          const button = Array.from(document.querySelectorAll<HTMLButtonElement>(selector)).find(b => b.textContent === text)
          if (button && button.getBoundingClientRect().height && !button.disabled) return button
          await new Promise(requestAnimationFrame)
        }
        throw Error(text)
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
    appendFileSync('.scratch/ar18.jsonl', JSON.stringify({ width, hash, round, i, cold, ...sample, workers: page.workers().length }) + '\n')
  }
}
