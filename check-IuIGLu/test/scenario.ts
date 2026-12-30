import { launch, waitRun } from './fixture.ts'

export async function populate(app: Awaited<ReturnType<typeof launch>>) {
  const { request } = app
  const orders = await request('/projects', { path: app.project })
  const inventory = await request('/projects', { path: app.second })
  const agent = (name: string, role: string, model: string) => request('/agents', { name, role, model, provider: 'lab' })
  const atlas = await agent('北辰', '追踪入口和调用关系，核对重复请求。', 'scout')
  const QA = await agent('青禾', '逐条核对产品要求和实现，标出缺失的证据。', 'scout')
  const scout = await agent('林深', '检查目录结构、配置和数据加载路径，引用代码原文。', 'review')
  async function task(goal: string, projectId: number, agentId: number, priority = '普通', context = '', criteria = '') {
    const { id } = await request('/tasks', { goal, projectId, agentId, priority, context, criteria })
    return { id, run: () => request(`/tasks/${id}/runs`, { agentId, requestId: crypto.randomUUID() }) }
  }
  const review = await task('核对库存初始化时的加载次数', inventory.id, QA.id, '高', '仓库终端启动时需要库存快照。请检查 src/start.ts。', '列出加载函数、调用次数和对应行号。')
  const stopped = await task('确认首屏请求的发起位置', orders.id, atlas.id, '普通', '检查 src/start.ts')
  const active = await task('追踪订单列表初始化过程', orders.id, scout.id, '高', '启动时首屏加载较慢。', '列出有关目录和启动说明。')
  await task('核对订单计数的更新时机', orders.id, QA.id)
  await task('检查库存快照的数据结构', inventory.id, atlas.id, '低')
  const [one, two] = await Promise.all([review.run(), stopped.run()])
  await waitRun(app, two.id, r => !!r.output)
  await request('/runs/' + two.id + '/stop', {})
  await waitRun(app, two.id, r => r.status === 'stopped')
  await waitRun(app, one.id, r => r.status === 'succeeded')
  return { active, review, orders, inventory, scout, QA, atlas }
}
