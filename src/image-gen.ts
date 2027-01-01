import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { imageGenTool } from '@buyong/pi-codex-image-gen'
import { defineTool } from '@earendil-works/pi-coding-agent'
import { validateToolArguments } from '@earendil-works/pi-ai'
import { Type, type Static } from 'typebox'
import type { PiExecutionTool } from './pi-execution.ts'
import type { ImageTicket } from './single-image.ts'
import { fingerprint, type ActionJournal } from './run-actions.ts'
import { createHash } from 'node:crypto'
import type { Workspace } from './development.ts'
import type { sessionRuntime } from './network.ts'

type Runtime = Awaited<ReturnType<typeof sessionRuntime>>
type Network = Pick<Runtime, 'withNetwork'> | Runtime
type ImageExecute = Parameters<typeof imageGenTool.execute>
const parameters = Type.Object({
  prompt: Type.String(),
  transparent_background: Type.Optional(Type.Boolean()),
  referenced_image_paths: Type.Optional(Type.Array(Type.String(), { maxItems: 5 })),
})

export function localImageProvider(runtime: Runtime) {
  const provider = runtime.getProvider('openai-codex')
  if (process.env.SWITCHBOARD_LAB !== '1' || !/^http:\/\/127\.0\.0\.1:\d+(?:\/codex)?$/.test(provider?.baseUrl ?? '')) return
  const auth = runtime.getProviderAuthStatus('openai-codex')
  if (auth.configured && auth.source === 'models_json_key') return provider
}

// The runner's registry is shared with extensions. Never send the host login to an extension's endpoint.
function imageRegistry(network: Network, signal?: AbortSignal, lab = false) {
  if (!('getAuth' in network)) throw Error('生图需要受管模型运行时')
  const codex = 'openai-codex'
  const overridden = () => network.getRegisteredProviderIds().includes(codex)
  if (overridden()) throw Error('受管生图不能使用扩展注册的 openai-codex 提供方')
  const provider = lab ? localImageProvider(network) : network.getProvider(codex)
  if (lab && !provider) throw Error('Pi 生图仅开放本地回环验证')
  return {
    async getProviderAuth(name: string) {
      if (name !== codex || overridden()) return
      const result = await network.getAuth(codex, { signal })
      if (lab && result?.auth.baseUrl && result.auth.baseUrl !== provider?.baseUrl) return
      return result
    },
    getProvider: (name: string) => name === codex ? provider : undefined,
  }
}

export function projectImageTool(workspace: Workspace, network: Network, provider = imageGenTool, ticket?: ImageTicket, journal?: ActionJournal) {
  const tool = imageTool(workspace, network, provider, ticket, journal)
  return defineTool({ ...tool, execute(id, input, signal, update, ctx) {
    return tool.execute(id, input, signal, update, provider === imageGenTool
      ? { sessionManager: ctx.sessionManager, modelRegistry: imageRegistry(network, signal) } : ctx)
  } })
}

export function piImageTool(workspace: Workspace, runtime: Runtime, manager: ImageExecute[4]['sessionManager'],
    ticket: ImageTicket | undefined, journal: ActionJournal, checkpoint?: () => Promise<void>): PiExecutionTool {
  const tool = imageTool(workspace, runtime, imageGenTool, ticket, journal, checkpoint)
  return { ...tool, async execute(id, params, signal, update) {
    signal.throwIfAborted()
    const input = validateToolArguments(tool, { type: 'toolCall', id, name: tool.name, arguments: params })
    return tool.execute(id, input, signal, update, { sessionManager: manager, modelRegistry: imageRegistry(runtime, signal, true) })
  } }
}

// Pi's extension accepts host filenames. Only give it copies of images read
// through the same isolated filesystem as read, never a model-supplied host path.
function imageTool(workspace: Workspace, network: Network, provider: typeof imageGenTool, ticket?: ImageTicket,
    journal?: ActionJournal, checkpoint?: () => Promise<void>) {
  return {
    name: 'image_gen', label: '生成图片', executionMode: 'sequential' as const, parameters,
    description: ticket?.fromPacket
      ? '仅限本单。读过 input.json 与全部参考图后只调用一次 image_gen，传 {"prompt":"@input.json"}。执行器直接读取已绑定的原文与有序参考并核验摘要，不转抄、不追加参数、不重试。'
      : '通过 Pi 的 ChatGPT 登录生成或编辑 PNG，会消耗订阅额度。仅按任务授权使用。参考图用副本相对路径，最多 5 张。返回副本中的新文件路径和图片，按需移动到交付位置。',
    async execute(id: string, { prompt, transparent_background = false, referenced_image_paths = [] }: Static<typeof parameters>,
        signal: ImageExecute[2], update: ImageExecute[3], context: ImageExecute[4]) {
      if (ticket?.fromPacket && prompt === '@input.json') {
        if (transparent_background || referenced_image_paths.length) throw Error('固定输入不能附加参考或更改底色')
        signal?.throwIfAborted()
        await workspace.access('input.json')
        const bytes = await workspace.readFile('input.json')
        if (bytes.byteLength > 32768) throw Error('单图参数文件过大')
        const input = JSON.parse(Buffer.from(bytes).toString('utf8'))
        const refs = input?.referenced_image_paths
        if (typeof input?.prompt !== 'string' || !Array.isArray(refs) || refs.length > 5 ||
            refs.some((s,i) => s !== 'ref-' + (i+1) + '.png') || Object.keys(input).length !== 2)
          throw Error('单图参数文件格式无效')
        prompt = input.prompt
        referenced_image_paths = refs
      }
      const temp = referenced_image_paths.length ? await mkdtemp(join(tmpdir(), 'switchboard-image-')) : undefined
      try {
        const references: Buffer[] = []
        const paths: string[] = []
        for (const reference of referenced_image_paths) {
          signal?.throwIfAborted()
          const copy = join(temp!, String(paths.length))
          await workspace.access(reference)
          const bytes = Buffer.from(await workspace.readFile(reference))
          references.push(bytes)
          await writeFile(copy, bytes)
          paths.push(copy)
        }
        signal?.throwIfAborted()
        const effect = fingerprint([prompt, transparent_background, references.map(bytes => createHash('sha256').update(bytes).digest('hex'))])
        const key = fingerprint(['image_gen', effect])
        let finish: ReturnType<ActionJournal['reserveExternal']> | undefined
        const result = await network.withNetwork(() => {
          signal?.throwIfAborted()
          journal?.check(key)
          ticket?.claim(prompt, references, transparent_background)
          finish = journal?.reserveExternal(key, { server: 'Pi', tool: 'image_gen', connection: 'openai-codex', effect })
          if (finish === null) throw Error('上次生图结果未知，待核对，未重复发送')
          return provider.execute(id, { prompt, transparent_background, referenced_image_paths: paths }, signal, update, context)
        }, ticket?.expires, signal)
        if (result.isError) {
          const message = result.content.filter(c => c.type === 'text').map(c => c.text).join('\n')
          throw Error(temp ? message.replaceAll(temp, '参考图') : message)
        }
        const image = result.content.find(c => c.type === 'image')
        if (!image) throw Error('图像工具未返回 PNG')
        signal?.throwIfAborted()
        const path = 'generated_images/' + crypto.randomUUID() + '.png'
        await workspace.mkdirParent('generated_images')
        const png = Buffer.from(image.data, 'base64')
        await workspace.write(path, png)
        if (!png.equals(await workspace.readFile(path))) throw Error('项目副本中的图片与生图回执不符')
        signal?.throwIfAborted()
        await checkpoint?.()
        signal?.throwIfAborted()
        ticket?.received(png)
        finish?.()
        return { content: [{ type: 'text' as const, text: '已写入项目副本：' + path }, image], details: { path } }
      } finally {
        if (temp) await rm(temp, { recursive: true, force: true })
      }
    },
  }
}
