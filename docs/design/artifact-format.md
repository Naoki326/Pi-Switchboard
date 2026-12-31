# 作品草稿 v1

[契约模块](../../src/artifacts/contract.ts) 只处理 JSON 数据。无需视图包、存储、工作区或浏览器。普通短文仍可沿用原交付流程。

```json
{
  "formatVersion": 1,
  "title": "编审意见",
  "sections": [{"id":"pause","title":"停顿","blocks":[
    {"id":"rule","kind":"text","text":"保留停顿。\n不要截短。"}
  ]}],
  "assets": [],
  "summary": [{"text":"不要截短。","target":{"sectionId":"pause","blockId":"rule","range":{"kind":"text","startLine":2,"endLine":2}}}],
  "map": {"name":"编审意见","children":[{"name":"停顿","target":{"sectionId":"pause"}}]},
  "projections": [{"schema":"editing","schemaVersion":1,"anchors":[{"sectionId":"pause"}],"dataRef":{"sectionId":"pause","blockId":"rule"}}]
}
```

## 读取与错误

- `parseArtifact(value: unknown): ArtifactDraft` 严格验证并返回新对象。作者校对时使用。错误抛出 `ArtifactError`，含 `code`、`path` 和带路径的 `message`，例如 `$.summary[1].target.blockId`。
- `readArtifactDraft(value: unknown)` 返回 `{draft, warnings: ArtifactError[]}`。读取时逐条忽略坏摘要、坏投影和坏导图节点。错误的导图定位不删除节点文字。无法使用的整个可选字段省略。正确条目保持原顺序。两个入口都拒绝损坏的正文、资源、依据、未知字段和超出清单字节预算的输入，不把残缺修订认作完整作品。
- `shape` 表示字段不合法，`version` 表示格式版本不支持，`limit` 表示超过预算，`duplicate` 表示标识重复，`reference` 表示引用缺失、成环或归属不符，`range` 表示范围类型或结束行错误。行号须为正安全整数，否则报 `shape`。

## 必需内容

`ArtifactDraft` 必填 `formatVersion: 1`、`title`、非空 `sections` 和 `assets` 数组。宿主另行绑定工作、周期、交付、作者、来源和快照摘要。外部输入不能指定这些事实。紧凑 JSON 的 UTF-8 字节数含所有内联内容，输入和规范化输出均不得超过 2 MiB。将大内容拆成固定资源，不截断原文。

- `Section` 必填作品内唯一的 `id`、`title` 和非空 `blocks`。可选 `parentId` 指向本稿区块，禁止成环，含根最多 32 层。`order` 为可选非负整数，解析不重排。可选 `source: {id,digest,startLine,endLine}` 指出原件标识、散列及原件行段。它描述出处，不授予路径读取能力。跨版复用稳定 ID，不按标题或位置推测相同区块。
- `Block` 的 `id` 在所属区块内唯一。`kind` 为 `text`、`markdown`、`code`、`table` 或 `diagram` 时必填可读 `text`，表格和图示保留文本原件。代码可有 `language`。`media` 和 `file` 必填显示名 `name` 和本稿 `assetId`，说明取资源的 `caption`。不执行文字中的代码或链接。
- `Asset` 必填作品内唯一的 `id`、`mediaType`、`byteLength`、`digest`、`caption` 和 `relation`。媒体类型使用不带参数的类型和子类型，规范化为小写。`work` 为作品，`attachment` 为本版附件，`reference` 为参考，`evidence` 为核对依据。字节数为非负安全整数，单件最多 32 MiB，合计最多 256 MiB。不得用路径、URL、会话或缓存代替固定材料。契约检查声明，封存时还须核对实际字节、媒体和散列。
- 所有 `digest` 为原始字节的 SHA-256，恰好 64 位小写十六进制。文本非空且非纯空白，保留 Unicode、空格和换行。标识为 1 至 128 个 Unicode 码点，可用字母、数字、下划线和连字符，首位以后也可用组合标记和点。

## 依据、定位和投影

修订在 `basis[]` 逐项给出 `{runId,digest}` 或 `{assetId}`。前者指底稿交付及内容散列，后者指本稿封存的底稿。项目适配器同时保留原修订、完整可读内容和来源映射。缺底稿的旧稿只展示原修订。宿主核对来源和交付归属，解析器不应用补丁。

`Target` 只指向本稿，必填 `sectionId`，可加 `blockId`。有块时可加 `range`。`{kind: 'text' | 'code', startLine, endLine}` 指块内原文或源码的从 1 开始的闭区间。CRLF、CR 和 LF 各算一次换行，末尾换行后保留空行。`{kind:'asset',assetId}` 必须与文件或媒体块一致。对外的 `Anchor` 由宿主给 `Target` 补上 `runId`，不接受草稿内跨版定位。

`summary[]` 每项为 `{text,target}`。`map` 节点有 `name`，可带唯一 `id`、原生 `ref`、独立正文 `target` 和 `children`。缺省子节点规范化为 `[]`。含根最多 32 层。导图节点标识不等于正文位置。

`projections[]` 每项声明 `schema`、正整数 `schemaVersion`、非空 `anchors: Target[]`、`dataRef` 和可选 `preferredView`。`dataRef` 只能引用覆盖区块中的 `{sectionId,blockId}` 或本稿 `{assetId}`。专业数据须保留在正文或完整可读附件中，不能内嵌为投影独有内容。删除投影不应改变原文、出处或材料。结构校验不证明语义完整，交付时仍需逐项核对无插件导出。
