import { launch } from './fixture.ts'
import { codeId, seedReview } from './artifact-fixture.ts'

// Serve the real workbench against an isolated fixture, without a project checkout.
const app = await launch()
try {
  await seedReview(app)
  console.log('隔离演示 · 报告、成员、代码和命令记录均为合成数据。按 Ctrl+C 退出。')
  for (const [id, label] of [['final', '待复核现场'], ['report', '长报告'], ['team', '成员分工'], [codeId, '开发成果']]) {
    console.log(`${label} ${app.url}/#desk/1/${id}`)
  }
  await new Promise<void>(resolve => process.once('SIGINT', () => resolve()))
} finally {
  await app.close()
}
