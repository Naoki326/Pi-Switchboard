import { launch } from './fixture.ts'
import { populate } from './scenario.ts'

const app = await launch()
try {
  const { active } = await populate(app)
  await active.run()
  console.log('隔离体验已就绪，打开', app.url)
  console.log('模拟模型只会按路径读取文本并摘录，不会推理。项目位于', app.dir)
  await new Promise<void>(resolve => process.once('SIGINT', () => resolve()))
} finally {
  await app.close()
}
