# 在项目副本开发和升级作品视图

普通短文直接交回。需要把作品和执行说明分开时，先调 `artifact_help({})`，按返回的 `draft` 示例写出完整正文。只有需要专门的阅读或定位方式时才做视图。移除整个 `artifact-views` 目录后，读者也要能从正文和固定附件读到全部内容。

## 工作台如何发现视图

阅读时只检查交付所属项目的 `artifact-views/index.json` 和索引声明的清单、入口。模块须通过散列和静态检查，不能使用链接。只在读者打开视图后，才在隔离环境中执行。添加或升级后重新打开阅览器即可；撤下时从索引移除该项。已打开的兼容实例可点「重新加载视图」。本机发现不发布正式项目版本；Agent 执行和检查工具仍只使用各自固定的副本。

旧 JSON 交付可以由包在清单顶层声明可选的 `legacyJson`，例如 `{"array":"play","required":{"n":"number","edits":"array"}}`。只在完整 JSON 对象不超过 512 KiB、没有重复字段、指定列表含 1–256 个非空字符串且要求的顶层字段全部符合类型（string、number、boolean、array）时适用。旧稿模式下 `context.legacy === true`，`projection` 是该版原有 JSON，`anchors` 和 `sections` 与列表元素顺序一致。切换条目时返回原锚点，不能从项目当前文件补造旧底稿或图片。新作品继续按 `accepts` 和投影匹配。

## 查本次副本

1. 查看工具名单和帮助列出的固定版本视图。用 `read` 查本项目的 `docs/agents/artifact-views.md` 和 `artifact-views/index.json`，文件不存在就用宿主提供的模板。不要从本机其他目录或更新的项目版本补读。
2. 查看已有包的 `manifest.json` 和项目保存的样例。按 [v1 格式](../design/artifact-format.md) 核对 `schema` 和 `schemaVersion`。能复用就只写投影，不复制包。
3. 没有项目副本时只交内联正文。不能开发时复用已知兼容包，或省略投影。复核时改动只供实验，`check_artifact_view` 查的是固定输入，不是实验副本。

## 在空项目做一份摘录

1. 调 `artifact_help({"topic":"views"})`。取 `模板=` 整行后面的 JSON，得到 `files`、`draft` 和 `viewId`。`files` 的键是项目相对路径，值是解码后要写入的原文。不要给模块再包一层 JSON 引号。
2. 把 `artifact-views/excerpt/main.js`、`manifest.json` 和 `sample.json` 写入同一个 `excerpt` 目录。最后写 `artifact-views/index.json`。已有索引则只合并一项，不覆盖别的包。真实作品不要放进项目样例。
3. 调 `check_artifact_view({draft,viewId})`。期望 `structure` 为 `valid`，`matches[0].selected` 为 `excerpt`，没有 `issue`。检查 `tree` 是否是本次编辑后的版本。工具不接收项目路径，不发布包，不替你暂存作品，也不运行模块。
4. 把样本的 `schemaVersion` 改成 `2` 再检查。确认报告指出 `accepts` 不匹配。还原样本，不要单为消除错误扩大支持范围。
5. 按本项目需要改名。同步修改目录、索引和清单的 `id`，以及作品的 `preferredView`。用有稳定标识的区块表达事实。将投影的 `dataRef` 指向数据，`anchors` 只列要交给该视图的范围。模块按[视图 API](../design/artifact-format.md#项目视图-api-1)返回节点树。

如果入口散列不符，在有 Node 的开发副本内按文件原始字节计算。把输出同时写入清单和索引的 `digest`，再检查一次。

```sh
node -e "const fs=require('node:fs'); console.log(require('node:crypto').createHash('sha256').update(fs.readFileSync('artifact-views/excerpt/main.js')).digest('hex'))"
```

## 升级、回退和交回

1. 另存旧样本，先用原包检查它。记录旧版支持的内容格式、锚点和应读到的内容。新增格式保留独立样本，避免改写历史作品。
2. 更新模块和 `accepts`，用**新包分别检查旧样本和新样本**。若数据形状不同，在投影数据中保留判别字段，或拆为不同的 `schema` 和包。不要把包版本当成内容格式版本。
3. 改清单或入口就升包版本。同步更新清单和索引的 `version`、`digest`。不支持旧样本时收窄范围，核对旧稿仍能按正文读取。回退时一起恢复原索引和对应的原包字节。
4. 在具备隔离预览的宿主上分别核对宽屏、窄屏、选择定位、关闭和移除。对照源材料清单检查无插件导出。静态通过不能证明交互或语义完整。没有预览条件就记录未测，不能直接在服务端导入项目模块。
5. 调 `prepare_artifact({draft})`，有附件时另传 `paths`。核对回执和被略过的线索。随正常项目交付交回包、样本和说明，列出已测范围及缺口。正式意见或整体交付仍用原交回工具。交付中的预览包不会自动成为其他工作的项目版本。

## 在宿主开发仓库离线预览

项目不一定有此脚本。项目 Agent 使用本次提供的工具，不能用宿主路径绕过副本限制。

```sh
CHROME=<本机浏览器路径> node scripts/check-artifact-view.ts <项目副本目录> <作品JSON文件> [视图ID]
```

1. 第一参数指向含 `artifact-views/index.json` 的项目副本。第二参数用副本内绝对路径或相对路径。无需资源字节时仍可直接传 v1 草稿文件。要看图片或用资源作 `dataRef`，传包含 `draft` 和 `paths` 的 JSON 文件。`draft` 是原草稿，`paths` 按资源 ID 逐一列出副本相对路径，例如 `{"data":"samples/data.json","picture":"samples/image.png"}`。相对路径从项目根算起，不从 JSON 所在目录算起。
2. 使用普通文件，不用链接、凭据或忽略文件。仅当输入文件位于项目根的 `.scratch/` 下时，离线命令也接受该目录内显式列出的本地样本。不要提交这些样本。此例外不适用于视图包或正式交付。输入限 2 MiB，资源单件限 32 MiB、合计限 256 MiB。命令核对长度、SHA-256 和媒体内容。图片用静态 PNG，资源型 `dataRef` 用不超过 2 MiB 的 UTF-8 文本或 JSON。
3. 逐条检查 `matches` 中的格式、版本、锚点、候选 `ids`、选中项 `selected` 和失败原因 `issue`。可指定视图 ID 消除歧义，该 ID 要适配每个投影。`coverage` 只列实际选取的投影。`previews` 按投影和窗口列出错误或首屏已解码的图片数 `decodedImages`。部分匹配仍预览可用项，但退出码为 1。只有所有投影及各窗口均通过才返回 `ok: true` 和退出码 0。
