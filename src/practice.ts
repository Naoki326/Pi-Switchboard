import { join } from 'node:path'
import express, { type Express } from 'express'
import type { Desk } from './model.ts'
import { deskSync } from './desk-sync.ts'
import { launch } from '../test/fixture.ts'
import { uploadBody } from './mail-attachments.ts'

async function start(dir: string) {
  const lab = await launch(join(dir, 'practice'))
  try {
    const desk: Desk = await lab.request('/desk')
    if (!desk.lab) throw Error('演练工作区未隔离')
    if (!desk.projects.length) await lab.request('/projects', { path: lab.project })
    for (const agent of [
      { name: '北辰', role: '主持订单调查，汇总证据并请求决定', model: 'lead' },
      { name: '林深', role: '复核运行条件和启动依赖', model: 'scout' },
      { name: '青禾', role: '调查状态保存和中断恢复', model: 'review' },
    ]) {
      if (!desk.agents.some(a => a.model === agent.model)) await lab.request('/agents', { ...agent, provider: 'lab' })
    }
    return lab
  } catch (error) {
    await lab.close()
    throw error
  }
}

export function mountPractice(app: Express, dir: string) {
  let workspace: ReturnType<typeof start> | undefined
  const syncDesk = deskSync()
  app.post('/practice/api/mail', uploadBody)
  app.use('/practice/api', async (req, res) => {
    const path = req.path
    const allowed = req.method === 'GET' ? /^\/(desk|tasks|mail|mail\/\d+\/attachments\/\d+|runs\/[\da-f-]+\/report)$/ :
      req.method === 'POST' ? /^\/(tasks|tasks\/\d+\/(dependencies|children|requirements|child-review|separate-acceptance|inquiry|board|runs|accept|after-accept|cancel|reopen|archive|project|team)|board\/\d+\/answer|runs\/[\da-f-]+\/stop|mail|mail\/\d+\/(wake|stop|handoff))$/ : null
    if (req.body?.develop || !allowed?.test(path)) return res.status(403).send('演练仅使用示例目录和模拟成员')
    workspace ??= start(dir).catch(error => { workspace = undefined; throw error })
    const lab = await workspace
    const upload = path === '/mail' && Buffer.isBuffer(req.body)
    if (upload || path.includes('/attachments/')) {
      const target = lab.url + '/api' + path + (req.query.download === undefined ? '' : '?download=1')
      const result = await fetch(target, upload ? { method: 'POST', headers: { 'Content-Type': req.get('Content-Type')! }, body: req.body } : undefined)
      for (const key of ['content-type','content-disposition','content-security-policy','x-content-type-options','cross-origin-resource-policy']) {
        const value = result.headers.get(key)
        if (value) res.set(key, value)
      }
      return res.status(result.status).end(Buffer.from(await result.arrayBuffer()))
    }
    const work = path === '/desk' ? req.query.work : undefined
    if (work !== undefined && (typeof work !== 'string' || !/^\d+$/.test(work) || !Number.isSafeInteger(Number(work)))) {
      return res.sendStatus(400)
    }
    const data = await lab.request(work === undefined ? path : path + '?work=' + work,
      req.method === 'POST' ? req.body ?? {} : undefined)
    if (path === '/desk') syncDesk(req, res, work === undefined ? undefined : Number(work), { ...data, practice: 'active' })
    else res.json(data)
  })
  app.get(/^\/practice$/, (_, res) => res.redirect('./practice/'))
  app.use('/practice', express.static('dist', { redirect: false }))
  return async () => {
    // start already cleans up and reports failures to the pending requests.
    const lab = await workspace?.catch(() => undefined)
    await lab?.close()
  }
}
