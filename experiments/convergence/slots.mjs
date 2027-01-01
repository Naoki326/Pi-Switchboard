// 可丢弃对照。只调用内存工位池，不启动工作台或任何执行者。
import { WorkSlots } from '../../src/work-slots.ts'

const jobs = ['动画甲', '动画乙', '动画丙', '动画丁', '研究甲', '研究乙']
for (const [label, keys] of [
  ['同一动画工作，按任务族', [1, 1, 1, 1, 2, 2]],
  ['拆成独立工作，按任务族', [1, 3, 4, 5, 2, 2]],
  ['拆成独立工作，沿用原投入归属', [1, 1, 1, 1, 2, 2]],
]) {
  const slots = new WorkSlots(1, 2000)
  const signal = AbortSignal.timeout(2000)
  const granted = []
  const expired = () => { throw Error('工位未释放') }
  await slots.acquire('占位', 0, signal, expired)
  const pending = jobs.map(async (job, i) => {
    await slots.acquire(job, keys[i], signal, expired)
    granted.push(job)
    slots.release(job)
  })
  slots.release('占位')
  await Promise.all(pending)
  console.log(label, granted.join(' → '))
}
