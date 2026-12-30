import { ModelRuntime } from '@earendil-works/pi-coding-agent'

export async function catalog() {
  const runtime = await ModelRuntime.create({ allowModelNetwork: false })
  try {
    if (runtime.getError()) throw Error('请检查 Pi 的 models.json 配置')
    return runtime.getAvailableSnapshot().map(({ provider, id }) => ({ provider, model: id }))
  } finally {
    await runtime.dispose()
  }
}
