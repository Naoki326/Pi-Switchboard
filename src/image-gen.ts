import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { imageGenTool } from '@buyong/pi-codex-image-gen'
import { defineTool } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { ImageTicket } from './single-image.ts'
import type { Workspace } from './development.ts'
import type { sessionRuntime } from './network.ts'

type Network = Pick<Awaited<ReturnType<typeof sessionRuntime>>, 'withNetwork'>

// Pi's extension accepts host filenames. Only give it copies of images read
// through the same isolated filesystem as read, never a model-supplied host path.
export function projectImageTool(workspace: Workspace, network: Network, provider = imageGenTool, ticket?: ImageTicket) {
  return defineTool({
    name: 'image_gen', label: '生成图片', executionMode: 'sequential',
    description: '通过 Pi 的 ChatGPT 登录生成或编辑 PNG，会消耗订阅额度。仅按任务授权使用。参考图用副本相对路径，最多 5 张。返回副本中的新文件路径和图片，按需移动到交付位置。',
    parameters: Type.Object({
      prompt: Type.String(),
      transparent_background: Type.Optional(Type.Boolean()),
      referenced_image_paths: Type.Optional(Type.Array(Type.String(), { maxItems: 5 })),
    }),
    async execute(id, { prompt, transparent_background = false, referenced_image_paths = [] }, signal, update, ctx) {
      const temp = referenced_image_paths.length ? await mkdtemp(join(tmpdir(), 'switchboard-image-')) : undefined
      try {
        const references: Buffer[] = []
        const paths: string[] = []
        for (const reference of referenced_image_paths) {
          signal?.throwIfAborted()
          const copy = join(temp!, String(paths.length))
          await workspace.access(reference)
          const bytes = Buffer.from(await workspace.readFile(reference))
          if (ticket) references.push(bytes)
          await writeFile(copy, bytes)
          paths.push(copy)
        }
        signal?.throwIfAborted()
        ticket?.claim(prompt, references, transparent_background)
        const result = await network.withNetwork(() => provider.execute(id,
          { prompt, transparent_background, referenced_image_paths: paths }, signal, update, ctx), ticket?.expires)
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
        ticket?.received(png)
        await workspace.write(path, png)
        return { content: [{ type: 'text', text: '已写入项目副本：' + path }, image], details: { path } }
      } finally {
        if (temp) await rm(temp, { recursive: true, force: true })
      }
    },
  })
}
