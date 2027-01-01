import { isAbsolute, normalize, relative, sep } from 'node:path'
import { validateToolArguments } from '@earendil-works/pi-ai'
import { createReadTool } from '@earendil-works/pi-coding-agent'
import { readMethodResource, type MethodPackage } from './method-package.ts'
import type { PiExecutionTool } from './pi-execution.ts'
import { imageType } from './report-image.ts'

export function methodRead(pkg: MethodPackage, root: string, project?: PiExecutionTool): PiExecutionTool {
  function verified(path: string) {
    try { return readMethodResource(pkg, relative(root, path)) }
    catch { throw Error('无法核实本次方法修订中的文件') }
  }
  const reader = createReadTool(root, {
    autoResizeImages: false,
    operations: {
      async access(path) {
        if (!path.startsWith(root + sep)) throw Error('只能读取本次方法包内的文件')
      },
      async readFile(path) { return verified(path) },
      async detectImageMimeType(path) {
        if (/\.(png|jpe?g|gif|webp)$/i.test(path)) return imageType(verified(path))
      },
    },
  })
  const tool = project ?? reader
  const scope = project ? '项目文件用相对路径，方法包用箱内绝对路径。' : '只读本次方法包内的绝对路径。'
  return {
    ...tool, executionMode: 'sequential', description: `${scope}${tool.description}`,
    async execute(id, params, signal, update) {
      const input = validateToolArguments(reader, { type: 'toolCall', id, name: 'read', arguments: params })
      const { path } = input
      if (project && !isAbsolute(path) && !/^(?:~|file:)/.test(path) && normalize(path).split(sep)[0] !== '..')
        return project.execute(id, params, signal, update)
      if (!path.startsWith(root + sep) || normalize(path.slice(root.length + 1)).split(sep)[0] === '..')
        throw Error('需要本次方法包内的绝对路径')
      return reader.execute(id, input, signal, update)
    },
  }
}
