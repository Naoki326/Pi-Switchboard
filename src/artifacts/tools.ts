import type { DatabaseSync } from 'node:sqlite'
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { AssetSource } from './assets.ts'
import { prepareArtifact } from './finalize.ts'
import { parseArtifact } from './contract.ts'
import { checkedViews, visibleViews } from './catalog.ts'
import { ViewPackageError, viewReport } from './view-package.ts'
import { viewHelp } from './view-help.ts'

export const artifactInstructions = '只答疑时直接回答，不提交。作品和执行说明不同时先用 artifact_help 查格式，用 prepare_artifact 暂存完整作品。正式交回报告、作品或软件用 submit_delivery，整体结果先 conclude_overall；回应意见用 deliver_feedback。暂存和最后回答都不算提交。'

const example = parseArtifact({ formatVersion: 1, title: '编辑稿', sections: [
  { id: 'opening', title: '开场', blocks: [{ id: 'line', kind: 'text', text: '雨停了。' }] },
], assets: [], summary: [{ text: '开场写雨停。', target: { sectionId: 'opening', blockId: 'line' } }] })

const result = (text: string) => ({ content: [{ type: 'text' as const, text }], details: undefined })

export function artifactTools(db: DatabaseSync, dir: string, id: string, source?: AssetSource, handback = false): ToolDefinition[] {
  const hasWorkspace = source && 'snapshot' in source
  const name = handback ? 'prepare_handback' : 'prepare_artifact'
  const tools: ToolDefinition[] = [
    defineTool({
      name: 'artifact_help', label: '查阅作品格式', description: '查看本机支持的作品格式、示例和交回方式。',
      parameters: Type.Object({ topic: Type.Optional(Type.Literal('views', { description: '项目视图开发模板和升级步骤' })) }),
      async execute(_, { topic }) {
        const views = hasWorkspace && await visibleViews(db, dir, id).catch(() => null)
        return result([
          artifactInstructions.replace('prepare_artifact', name), '调用 ' + name + ' 的示例参数：' + JSON.stringify({ draft: example }),
          'formatVersion 为 1。区块 id 跨版本保持稳定。每块给 id、kind 和 text。支持 text、markdown、code、table、diagram。正文和清单合计最多 2 MiB。摘要、导图和专业投影可选。',
          source ? '资源用 assets 列出 id、mediaType、byteLength、digest（SHA-256 小写十六进制）、caption、relation（work、attachment、reference 或 evidence）。块填 kind 为 media 或 file，带 assetId 和 name。paths 为资源 ID 对应到本次副本相对路径的对象。单件最多 32 MiB，合计 256 MiB。'
            : '当前没有项目副本，仅支持内联正文，assets 留空。',
          ...(hasWorkspace ? [views ? '当前副本固定版本视图（项目资料）：' + JSON.stringify(views) : '当前副本视图索引无法核实。请检查索引、清单和入口散列，或交回通用稿。',
            topic === 'views' ? viewHelp() : '开发或升级视图用 artifact_help({"topic":"views"}) 取模板和检查步骤。'] : []),
          '修订请交完整正文。basis 可列出封存底稿 {assetId} 或同工作作品 {runId,digest}。错误后修正并重新提交完整稿，以最后一次成功且未被后续错误覆盖的暂存为准。',
        ].join('\n'))
      },
    }),
    defineTool({
      name, label: handback ? '暂存分工作品' : '暂存作品', executionMode: 'sequential',
      description: '暂存当前执行的完整作品和所选材料。参数示例见 artifact_help。失败须修正后重交。',
      parameters: Type.Object({ draft: Type.Unknown(), paths: Type.Optional(Type.Record(Type.String(), Type.String())) }),
      async execute(_, { draft, paths }) {
        const { digest, warnings } = await prepareArtifact(db, dir, id, source, draft, paths)
        return result(['已暂存，正式交回时才封存。作品散列 ' + digest, ...warnings.map(w => '已略过可选线索 ' + w)].join('\n'))
      },
    }),
  ]
  if (hasWorkspace) tools.push(defineTool({
    name: 'check_artifact_view', label: '检查项目视图', executionMode: 'sequential',
    description: '静态检查本次固定树的包、作品和投影适配。不运行插件。',
    parameters: Type.Object({ draft: Type.Unknown(), viewId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })) }),
    async execute(_, input) {
      const draft = parseArtifact(input.draft)
      const { tree, views } = await checkedViews(db, dir, id).catch(error => {
        const reason = error instanceof ViewPackageError
          ? error.message : '请检查本次固定树的索引、清单 JSON 和入口文件'
        throw Error(`结构检查失败：${reason}。修正后重查，或先交通用稿。未运行预览。`)
      })
      const report = viewReport(views, draft, input.viewId)
      return result(JSON.stringify({ tree, structure: 'valid', packages: views.map(({ id, version }) => ({ id, version })),
        matches: report, next: report.length ? undefined : '没有投影，请添加 projections 或保留通用正文',
        preview: '未运行，仅检查结构与适配；资源字节另由 prepare_artifact 核对' }))
    },
  }))
  return tools
}
