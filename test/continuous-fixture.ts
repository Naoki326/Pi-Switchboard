import { once } from 'node:events'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { json } from 'node:stream/consumers'
import { serve, temporaryRoot } from './fixture.ts'

// Deliberately split a reply across a user-controlled gate. No external endpoint or key.
export async function continuousFixture() {
  const dir = temporaryRoot('sb-dialog-')
  const config = join(dir, 'pi-config')
  mkdirSync(config)
  const gate = Promise.withResolvers<void>()
  const requests: string[] = []
  const provider = createServer(async (req, res) => {
    if (req.method === 'HEAD') return void res.writeHead(204).end()
    const { messages, model } = await json(req) as { messages: { role: string }[]; model: string }
    requests.push(JSON.stringify(messages))
    // 重建时原问题和本次问题在同一条消息中，只响应本次问题。
    const query = messages.at(-1)?.role === 'user' ? JSON.stringify(messages.at(-1)).split('本次问题：').at(-1)! : ''
    const id = crypto.randomUUID()
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (delta: object, finish_reason: string | null = null) => {
      res.write(`data: ${JSON.stringify({ id, model, object: 'chat.completion.chunk', created: 1, choices: [{ index: 0, delta, finish_reason }],
        usage: finish_reason ? { prompt_tokens: 600, completion_tokens: 80, total_tokens: 680, prompt_tokens_details: { cached_tokens: 240 } } : undefined })}\n\n`)
    }
    if (query.includes('列出工具')) {
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_list', type: 'function', function: { name: 'mcp_list', arguments: '{"server":"pi-switchboard"}' } }] })
      send({}, 'tool_calls')
    } else {
      const live = query.includes('展开说明')
      const text = live ? '**先核对原始记录**，再判断哪些结论需要更新。' : query.includes('纠正方向') ? '收到，先核对首屏的请求次数。' :
        query.includes('后续要求') ? '依据已列出。' : query.includes('下一步') ? '建议先核对 **首屏请求**。记录首次加载时的请求数，再比较刷新后的结果。' :
        query.includes('接着上次') ? '已经核对上次列出的工具。' : '可以先用 `task_search` 查找工作，再用 `task_get` 核对当前要求。'
      send({ role: 'assistant', content: text })
      if (live) await gate.promise
      send({ content: live ? '\n\n接下来会比较两次采样。' : '' })
      send({}, 'stop')
    }
    res.end('data: [DONE]\n\n')
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const address = provider.address()
  if (!address || typeof address === 'string') throw Error('未启动回环服务')
  const lab = { api: 'openai-completions', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'fixture', models: [{ id: 'scout' }, { id: 'review' }] }
  writeFileSync(join(config, 'models.json'), JSON.stringify({ providers: { lab } }))
  const app = await serve(dir, config, true)
  const { id } = await app.request('/agents', { name: '北辰', role: '核对项目事实与验证依据', provider: 'lab', model: 'scout' })
  return { ...app, requests, shutdown: app.close, start: app.url + '/#mail/new/' + id, release: gate.resolve, async close() {
    gate.resolve()
    await app.close()
    provider.closeAllConnections()
    await provider[Symbol.asyncDispose]()
    rmSync(dir, { recursive: true, force: true })
  } }
}
