# AR-12 旧 JSON 容器选段

已在隔离环境验证。桌面追问收到所选对象的完整原文，包括两个同名键和 `9007199254740993`。手机触控模拟提出意见时，所选数组包含两个对象。两者的选段正文和目录都不含容器外的同一行旁支。正式意见另有原交付上下文，此处只核对其中的选段。追问返回原版第 4 行的同一块。

## 复现

基线 `d5e4c4d`。在临时服务和 Chromium 用 `npm run build`、`CHROME="$CHROME" node --test test/json-anchor.browser.ts` 复现。桌面点击对象和手机触控模拟点选数组后，HTTP 请求、信件或意见记录都有原版的 `sectionId` 和 `blockId`。追问也能回到同一块。两次模拟收件断言均失败，追问 `actual: '对象'`，意见 `actual: '数组'`。`resolveAnchor` 仅在没有块 ID 时展开子项，有块 ID 则截取了界面标签。

## 修复和验证

复现提交 `7cdbeee`，修复 `eac7796`。旧资料解释器在遇到闭括号时记录原文和目录的边界，不把这些偏移量写入清单。服务端先校验块与范围，再从原文取选段。带块、无块和搜索命中标签的有效单行范围都指向同一个容器。保留 4096 个 UTF-16 单元的节选限制。没有修改阅览器、邮件或提供者。

`readArtifactSource` 统一拆围栏，提供原文、起点和解析值。`readArtifact` 仍只返回原分类结果。导图复用解析值，旧 JSON 按原文逐项扫描，只有带转义的键需要单独解码。区块和导图共用契约的 32 层上限。

使用 Node 26.15.1、临时 SQLite 和 lab。`CHROME` 指向本机 Chromium，`ARTIFACT_SAMPLES` 指向已核对的四份只读交付。工作树下已建 `.scratch/`。

```sh
export TMPDIR="$PWD/.scratch" CHROME ARTIFACT_SAMPLES
npm run check
npm run build
node --test test/json-anchor.browser.ts
node --test test/json-anchor.test.ts test/artifact-contract.test.ts test/artifact.test.ts
node --test --test-name-pattern='按交付核验选段|片段按原版取文' test/inquiry-thread.test.ts test/feedback.test.ts
ARTIFACT_BROWSER=1 node --test test/artifact-legacy.test.ts
node --test --test-name-pattern='历史双稿选末段.*1440px' test/inquiry.browser.ts
git diff --check
```

静态检查、构建和差异检查成功。按上述测试顺序记录结果。

| 通过 | 核对内容 |
|---|---|
| 2/2 | Chromium 1440×960 追问和 390×844 触控意见。修复前相同脚本 0/2。比对实际请求、持久化锚点、模拟收件的选段和追问返回位置。 |
| 22/22 | 同行同名容器、空对象、空数组、字符串“对象”和“数组”、普通同名文字、`false`、`null`、`-0`、`1.00e3`、转义键、CRLF 第 5 至 7 行、越界拒绝、节选、32 和 33 层，以及原契约与分类回归。 |
| 2/2 | 追问分支和意见重放保持原版原段。 |
| 6/6 | #5、#6、两份 #8 分别回查 13、9、70、65 节。浏览器和服务端定位一致，隔离库执行与验收记录不变。 |
| 1/1 | #8 双稿主窗选末段，两次分支追问后返回原处。截图仅留本地 `.scratch/`。 |

按专项范围未跑 B1、B6 大基准，不报告性能结论。未做真机、完整回退或全链路验收。双端交互仍待用户复看。未部署、未推送。
