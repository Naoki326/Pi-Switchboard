import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout } from 'node:timers/promises'
import type { Mail } from '../src/mail.ts'
import { launch, prepare } from './fixture.ts'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

test('私聊附件：实际多模态请求、分支内文本、下载、重试与越界隔离', async t => {
  const app = await launch()
  t.after(app.close)
  const { agentId } = await prepare(app)
  const url = app.url + '/api/mail'
  const requestLog = () => readFileSync(join(app.dir, 'requests.jsonl'), 'utf8')
  async function upload(requestId: string, question: string, data = '附件内的编号：A893', to = agentId) {
    const body = new FormData()
    body.set('message', JSON.stringify({ agentId: to, requestId, question }))
    body.append('file', new Blob([Buffer.from(png, 'base64')]), '截图 1.png')
    body.append('file', new Blob([data]), '说明.md')
    body.append('file', new Blob([new Uint8Array([0, 255])], { type: 'image/png' }), '测试.png')
    return fetch(url, { method: 'POST', body })
  }
  async function reply(mail: Mail) {
    await app.request('/mail/' + mail.id + '/wake', {})
    const stop = Date.now() + 15000
    while (true) {
      const m: Mail = (await app.request('/mail')).find((m: Mail) => m.id === mail.id)
      if (!['queued', 'running'].includes(m.status)) return m
      if (Date.now() > stop) throw Error(JSON.stringify(m))
      await setTimeout(40)
    }
  }
  const mail: Mail = await (await upload('once', '')).json()
  assert.deepEqual(mail.attachments?.map(f => f.mime), ['image/png', 'text/plain', 'application/octet-stream'])
  assert.equal((await (await upload('once', '')).json()).id, mail.id)
  assert.equal((await upload('once', '', '另一份文件')).status, 409)
  assert.equal((await upload('release', '上线 #9')).status, 400)
  assert.equal((await app.request('/mail')).length, 1)
  assert.equal(requestLog(), '')
  assert.doesNotMatch(JSON.stringify(await app.request('/mail')), /iVBORw0K|A893|digest/)
  const [pic, doc, binary] = mail.attachments!
  const path = `${url}/${mail.id}/attachments/`
  const image = await fetch(path + pic.id)
  assert.equal(image.headers.get('content-type'), 'image/png')
  assert.equal(Buffer.from(await image.arrayBuffer()).toString('base64'), png)
  const download = await fetch(path + binary.id)
  assert.match(download.headers.get('content-disposition')!, /^attachment;/)
  assert.equal(download.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(await (await fetch(path + doc.id)).text(), '附件内的编号：A893')
  const sent = await reply(mail)
  assert.equal(sent.status, 'succeeded', sent.error ?? '')
  assert.match(sent.answer!, /A893/)
  const requests = requestLog().trim().split('\n').map(line => JSON.parse(line))
  const parts = requests[0].messages.at(-1).content
  assert.equal(parts.find((p: {type: string}) => p.type === 'image_url')?.image_url.url, 'data:image/png;base64,' + png)
  assert.match(JSON.stringify(requests[1].messages), /A893/)
  const follow = await app.request('/mail', { agentId, requestId: 'reply', question: '读取附件 ' + doc.id, replyTo: mail.id })
  const continued = await reply(follow)
  assert.match(continued.answer!, /A893/)
  assert.equal(continued.sessionId, sent.sessionId)
  const next = JSON.parse(requestLog().trim().split('\n')[requests.length])
  assert.doesNotMatch(JSON.stringify(next.messages.at(-1)), /说明\.md|iVBORw0K/)
  assert.match(JSON.stringify(next.messages.slice(0, -1)), /说明\.md/)
  assert.equal((await fetch(`${url}/${follow.id}/attachments/${pic.id}`)).status, 404)
  const other = await (await upload('other', '读取附件 ' + doc.id, '隔离')).json()
  const refused = await reply(other)
  assert.match(refused.answer!, /附件不在当前对话分支/)
  assert.doesNotMatch(requestLog().trim().split('\n').at(-1)!, /A893/)
  const { id } = await app.request('/agents', { name: '文本同事', role: '咨询', model: 'review', provider: 'lab' })
  const unsupported = await reply(await (await upload('text', '', '数据', id)).json())
  assert.match(unsupported.error!, /不支持看图/)
})
