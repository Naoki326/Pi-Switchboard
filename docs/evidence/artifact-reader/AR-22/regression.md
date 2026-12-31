# R1 至 R8 回归记录

## 运行边界

在主目录之外建立隔离汇总分支。测试在单独的 detached 工作树运行，源码、临时目录和卷不与生产共用。测试目录边界很重要：在工作树下使用短的 `.scratch/k.XXXX/tree` 和同级 `t`；为 `t` 建独立空 Git 仓库再设为 TMPDIR，不让项目夹具继承外层忽略规则。运行时 Node 26.15.1 和工作区用的浏览器、离线依赖在隔离目录解析；入口浏览器是 Chromium 145.0.7632.6，非真实手机。降版使用旧程序的临时副本，不启动原工作台。模拟提供者只处理测试中的执行，未向在线模型发出请求。

|分组|实际入口|主要覆盖|
|---|---|---|
|check、build、unit|npm run check、npm run build、npm test|类型、构建、领域与服务回归，包含 macOS 私有工作区|
|e2e|npm run e2e|现有工作入口、项目迁移、提问、私聊、取消、手机触控|
|artifacts|npm run e2e:artifact|R1–R4：原报告、图表、检索、命令、意见弹窗、返回|
|integration|artifact-*.integration.ts、check-artifact-view.integration.ts|R1、R4、R8：收尾、撤销、读写、升级、资源、离线下载、CLI|
|reader|artifact-{accept,body,images,map,panes,requests,summary}.browser.ts|R1–R5、R7、R8：同版三入口、正文优先、跨版本和验收|
|desk|work-library、responsive-desk、verification、development、versions、decision-delivery、adoption、plan|R2、R4、R5：入口、历史、代码起点、验证、采用与验收独立|
|collab|inquiry、feedback、feedback-recovery、feedback-items、after-accept、cancel、project-move、continuity|R5–R7：分支回信、分项补齐与恢复、取消、迁移、重开|
|views|view-isolation、view-lifecycle、view-surface、view-surface-media|R8：超时、清退、撤包、升级、错版和媒体|
|extra|artifact-focus、inquiry-repeat、json-anchor、current-work、delivery-facts、mindmap|R1–R3、R5、R6：焦点、轮询、同一引文、容器、手势|
|contexts|mail-source、mail-studio、extension-controls、storage|主干私聊来源和摘录、黑板回位、扩展与存储入口|
|journey|npm run e2e:artifact:journey|R8 及交叉旅程：独立项目、升级撤包、脱机、备份降版与重新升级|

未写后缀的专项均为 `test/<名>.browser.ts`。各组执行 `node --test --test-concurrency=1`，原 npm 脚本保持自身并发。integration 与 journey 都包含备份恢复用例，不能把各组求和称作互不重叠的用例数。工作库对照需要 ARTIFACT_MAIN 指向带探针的主干工作树，真实材料通过 ARTIFACT_SAMPLES、ARTIFACT_ARCHIVE、DIRECTOR_PROJECT、SOFTWARE_PROJECT、INDEPENDENT_PROJECT、INDEPENDENT_V1 指向独立只读输入。真实材料未提供或工具缺失时不要把替身和跳过算作通过。

## 历史失败和处理

- `b99a248`：初跑 449 项，396 通过、31 失败、22 跳过。旧任务查询、交接和工作台断言及失败清理见 [变更索引](changes.md)。这是失败的试跑，不参与后续通过数。
- `4dbfb4e`：`stack/.scratch/release.1c31EL/results.tsv`。旧候选出现一次离线下载超时、四项 CLI 故障、能力空状态和三宽版本选择器错误。另有 npm test 425/450、3 失败、22 跳过。长 TMPDIR 令 Unix socket 连接提前以 EINVAL 返回而非被隔离层拒绝，目录名含 release 又触发禁止远端发布参数的断言。只改测试环境，使用短目录，两项在原断言下通过。第三项在 `4ea8176` 也失败：模拟提供者在「只补说明」时没使用正式工具，未形成可接续交付；`01dfdf5` 改为正式交回并断言反馈类型、说明和原版本。三组短路径合跑先 14/15 后 15/15（`stack/.scratch/{mac-before,short-tests,short-green}.log`）。
- `01dfdf5`：`stack/.scratch/r.oeHd/results.tsv`，对应 `stack/.scratch/last-suite.log`。check、build 通过。unit 434/456、22 项非本平台工作区测试跳过；artifacts 16/16、integration 43/43、reader 18/18、desk 49/50（OverlayFS 网页交付跳过）、collab 43/43、views 7/7、extra 17/17、contexts 14/14、journey 3/3。仅 e2e 17/18；工作卡发生真实失焦位移，见 [失败轨迹与复验](mail-tap.md)。无脚本下载在该次原限时内通过，但其他轮次有间歇失败，另行保留。
- 之后又合入 [历史清单](../AR-06/manifest.md)、[长段定位](../AR-08/line.md)、[可见格首帧](../AR-17/visible-frame.md)、[失败章节重试](../AR-18/retry.md)。`a24ef0e` 将此前的私有双稿意见演练固化为 `test/artifact-opinion.browser.ts`，四宽从实际末段发意见、核对重放及补齐，打开第 4 次回应交付，单独运行 4/4（`stack/.scratch/feedback-site.log`）。本次 extra 加入该用例及 artifact-line-text，views 加入 view-retry。
