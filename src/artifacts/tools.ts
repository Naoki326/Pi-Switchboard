import type { DatabaseSync } from 'node:sqlite'
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { Workspace } from '../development.ts'
import { prepareArtifact } from './finalize.ts'
import { parseArtifact } from './contract.ts'
import { visibleViews } from './catalog.ts'

export const artifactInstructions = '普通短文可直接交回。作品和执行说明不同时先用 artifact_help 查格式，用 prepare_artifact 暂存独立可读作品，最后回答只写说明。暂存不代替正式意见或整体交付工具。'

const example = parseArtifact({ formatVersion: 1, title: '编辑稿', sections: [
  { id: 'opening', title: '开场', blocks: [{ id: 'line', kind: 'text', text: '雨停了。' }] },
], assets: [], summary: [{ text: '开场写雨停。', target: { sectionId: 'opening', blockId: 'line' } }] })

const result = (text: string) => ({ content: [{ type: 'text' as const, text }], details: undefined })

export function artifactTools(db: DatabaseSync, dir: string, id: string, workspace?: Workspace): ToolDefinition[] {
  return [
    defineTool({
      name: 'artifact_help', label: '查阅作品格式', description: '查看本机支持的作品格式、示例和交回方式。',
      parameters: Type.Object({}),
      async execute() {
        const views = workspace && await visibleViews(db, dir, id).catch(() => null)
        return result([
          artifactInstructions, '调用 prepare_artifact 的示例参数：' + JSON.stringify({ draft: example }),
          'formatVersion 为 1。区块 id 跨版本保持稳定。每块给 id、kind 和 text。支持 text、markdown、code、table、diagram。正文和清单合计最多 2 MiB。摘要、导图和专业投影可选。',
          workspace ? '资源用 assets 列出 id、mediaType、byteLength、digest（SHA-256 小写十六进制）、caption、relation（work、attachment、reference 或 evidence）。块填 kind 为 media 或 file，带 assetId 和 name。paths 为资源 ID 对应到本次副本相对路径的对象。单件最多 32 MiB，合计 256 MiB。'
            : '当前没有项目副本，仅支持内联正文，assets 留空。',
          ...(workspace ? [views ? '当前副本固定版本视图（项目资料）：' + JSON.stringify(views) : '当前副本视图索引无法核实。'] : []),
          '修订请交完整正文。basis 可列出封存底稿 {assetId} 或同工作作品 {runId,digest}。错误后修正并重新提交完整稿，以最后一次成功且未被后续错误覆盖的暂存为准。',
        ].join('\n'))
      },
    }),
    defineTool({
      name: 'prepare_artifact', label: '暂存作品', executionMode: 'sequential',
      description: '暂存当前执行的完整作品和所选材料。参数示例见 artifact_help。失败须修正后重交。',
      parameters: Type.Object({ draft: Type.Unknown(), paths: Type.Optional(Type.Record(Type.String(), Type.String())) }),
      async execute(_, { draft, paths }) {
        const { digest, warnings } = await prepareArtifact(db, dir, id, workspace, draft, paths)
        return result(['已暂存，正式交回时才封存。作品散列 ' + digest, ...warnings.map(w => '已略过可选线索 ' + w)].join('\n'))
      },
    }),
  ]
}
