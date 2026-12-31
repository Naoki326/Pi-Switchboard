import { parseArtifact } from './contract.ts'
import { moduleDigest, packageLimit } from './view-package.ts'

const entry = `let context
function render() {
  return { tree: { kind: 'stack', key: 'root', children: [
    { kind: 'text', key: 'body', text: String(context.projection) },
    { kind: 'button', key: 'source', label: '定位原文' }
  ] } }
}
export function mount(input) { context = input; return render() }
export function update(event) {
  const result = render()
  if (event.type === 'select' && event.key === 'source') result.selection = context.anchors[0]
  return result
}
export function dispose() { context = undefined }
`

export function viewHelp() {
  const pin = { id: 'excerpt', version: '1.0.0', digest: moduleDigest(Buffer.from(entry)) }
  const target = { sectionId: 'opening', blockId: 'line' }
  const draft = parseArtifact({ formatVersion: 1, title: '编辑稿', assets: [], sections: [
    { id: 'opening', title: '开场', blocks: [{ id: 'line', kind: 'text', text: '雨停了。' }] },
  ], projections: [{ schema: 'excerpt', schemaVersion: 1, anchors: [target], dataRef: target, preferredView: pin.id }] })
  const manifest = { ...pin, name: '摘录', apiMajor: 1, requiredFeatures: [], entry: 'main.js', accepts: [{ schema: 'excerpt', min: 1, max: 1 }] }
  const files = {
    'artifact-views/excerpt/main.js': entry,
    'artifact-views/excerpt/manifest.json': JSON.stringify(manifest),
    'artifact-views/excerpt/sample.json': JSON.stringify(draft),
    'artifact-views/index.json': JSON.stringify({ views: [pin] }),
  }
  return [
    '先查本次副本 docs/agents/artifact-views.md（如有）和 artifact-views/index.json。只复用匹配的包。无开发工具或旧副本缺包时交完整通用稿，不借用其他版本。',
    '按下列相对路径写入文件内容。已有索引只合并 views 项，保留其他包。不要把真实私有稿件放进样例。',
    '模板=' + JSON.stringify({ files, draft, viewId: pin.id }),
    `包目录名与 id 一致（字母数字开头，后接字母数字、_ 或 -，最多64个 ASCII 字符）。清单和单文件 JS 共 ≤${packageLimit / 1024} KiB。禁止 import、DOM、网络和宿主调用。`,
    'mount(context) 与 update(event) 都返回 {tree}。context 含 title、version、sections[{id,title,blocks:[{id,text}]}]、anchors、assetIds、projection。dataRef 指向正文块或 ≤2 MiB 的 UTF-8 text/* 或 application/json 资源，JSON 解析为值，普通文字为字符串。',
    'anchors 列 {sectionId,blockId?,range?}。行段需 blockId，range 为 {kind:"text"或"code",startLine,endLine}，从1开始含两端。仅响应用户 select/input 时可加 selection，原样返回一个 anchors 成员。focus 不回发，dispose 清理状态。',
    '事件看 type：select/input 带 key、可选 value；focus 带 target；resize 带 width,height；viewport 带 start,end。树节点用唯一非空 key 和 kind。stack/row/grid/list 用 children，text 用 text，button 用 label、可选 selected，range 用 label,min,max,value 整数范围，image 用 assetId,alt，table 用 columns,rows 字符串，code 用 text、可选 startLine,line。结果 ≤256 KiB，深度 ≤32，节点含表格单元 ≤2048。',
    '开发副本写完后调用 check_artifact_view({draft,viewId})，按报告修正重试。复核副本只查原固定树。apiMajor=1，requiredFeatures=[]，accepts 按 schema 和 schemaVersion 闭区间匹配。preferredView 优先，其次唯一 default:true 的索引项或唯一匹配；歧义则用正文。',
    '升级先用旧 sample.json 检查，再测新样本。保留旧样本和稳定锚点，按实际支持范围改 accepts。清单或模块改动都提升 x.y.z 版本，按入口文件实际字节（含末尾换行）重算 SHA-256 小写十六进制，同步清单和索引的 version、digest。回退恢复旧包和索引，不改历史作品。',
    '检查不运行插件。另在隔离浏览器核对宽窄预览、定位、移除后正文与附件。用 prepare_artifact({draft}) 暂存，随项目交回包、样例、兼容范围和未测项。项目采用前不算发布。',
  ].join('\n')
}
