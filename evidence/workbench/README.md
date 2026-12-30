# 工作台项目识别与环境接续

只用临时 SQLite、临时目录和本机回环模拟模型。合成实例以「订单看板」为实际项目根，先登记干扰项目「库存查询」，再登记实际根。工作和成员编号均为合成数据。未使用正式管理服务、外部模型或发布流程。

## 分段证据

| 链路 | 实测 | 依据 |
| --- | --- | --- |
| A 新交办 | 不同成员收信，多轮讨论后简短认可，模型误填 `null`。待确认卡显示订单看板 #2，确认前无工作，确认后同一工作有且仅有一次 `develop` 排程。内置 `task_create` 在审批前解析，拒绝不建档。编辑独立、仅建档、取消、歧义、咨询及管理操作有反例。 | `src/workbench-project.ts`、`src/handoff.ts`、`src/control-mcp.ts`；桌面 [交办卡](1360-project.png) / [原话题进度](1360-progress.png)，手机 [交办卡](390-project.png) / [原话题进度](390-progress.png) |
| B 自助解阻 | 先构造缺入口的旧独立工作，再登记实际根。原话题追问无需重报编号；当前完整标题优先于前一轮编号，部分标题不替代完整标题。系统解除纯环境问题，原问题仍在，`answer=null`；混合问题保留业务待决，不启动。 | `src/mail.ts`、`src/mail-work.ts`、`src/environment.ts`、`src/board.ts`；`test/workbench.test.ts` 的旧卡、并发、标题与混合提问用例 |
| C 隔离接续 | 核对原负责人、预设、协作白名单、原执行不变，新执行的 `replyTo`、项目及 `access=develop`。并发答复、重复修复及重启重发不重复排程。仅记录、仅挂项目、明确暂缓不启动。过期审批不扩大范围；原独立咨询不提权。 | `src/server.ts` 的 `repairEnvironment`、`scheduleDevelopment` 与答复路由；`test/independent.test.ts`、`test/versions.test.ts`；启动前范围：[桌面](1360-advance.png) / [手机](390-advance.png) |

**排程不等于开发成功。** 进度截图中的「最近执行失败」是本副本嵌套 `bwrap` 无法建立命名空间的实际结果。已核对页面显示的工作、项目和失败状态，未据此认定有可用工具、成功测试或代码交付。

## 复跑与本轮结果

在项目根使用 Bash、Node 25.9 或更高版本。浏览器用 `CHROME` 指向可用 Chromium。

```sh
npm run check
npm run build
node --test --test-concurrency=3 test/{workbench,handoff,control-mcp,mail-work,independent,advance,relay,team,versions,board,development,mail,project}.test.ts
node --test test/workbench.browser.ts
node --test test/handoff.browser.ts
```

- 类型检查和构建通过。Playwright 新增桌面/手机用例 4/4，通过既有交办回归 6/6（实测时将既有脚本的截图重定向到临时目录，不覆盖原证据）。
- Node 回归 68 项：56 通过，2 失败，10 跳过。新增 `workbench.test.ts` 25 项中 22 通过，3 项真实隔离验证跳过。
- `test/board.test.ts:24` 与 `test/mail.test.ts:151` 失败，原因均为 `bwrap: Creating new namespace failed ... ENOSPC`。另有 4 项因同一限制跳过（新增 3 项和已有交办 1 项），6 项仅支持 Windows（`development` 5 项、`project` 1 项）。这些项目均待宿主复验。合成快照回归通过，不等于宿主历史版本检出已经通过。

## 支持隔离执行的 Windows 宿主补验

```sh
node --test test/workbench.test.ts test/board.test.ts test/mail.test.ts test/handoff.test.ts test/project.test.ts test/development.test.ts
```

逐项检查结果与跳过数。`test/workbench.test.ts` 三条「真实隔离工具」路径分别经新卡、修复旧阻塞、答复继续启动，要求新会话真实读取 `marker.txt` 中的随机标志，按读取值写入 `probe.test.cjs`，执行 `node --test probe.test.cjs` 并得到退出码 0。报告必须有对应工具活动、交付版本和含随机标志的补丁。源项目与干扰项目标志不变，两个原目录中均无新增测试文件。

## 判定限制

- 识别基于本次分支、明确的开发目的和已登记的真实根目录，不依据唯一项目、项目名或固定编号。自然语言规则不覆盖所有说法；无法确定为纯环境问题时保留待决。跨话题指定工作可用工作编号或《完整唯一标题》。
- 卡片确认与工具审批分开。负责人推进界面和内置工具展示将生效的项目，在写入时复查范围。仅答复或关联本身不触发模型。新卡及新建表单确认的独立选择单独记录；对没有该标记的升级前交办，只用原卡所在分支的用户明确独立指令否决自动扩权，不把私聊内容带到工作中。旧数据未保存的手工操作无法从空项目字段单独还原。
- 系统解除以 `environmentResolvedAt` 留痕，部分解除以 `remainingQuestion` 保留业务待决；不伪造人的答复，不把阻塞轮当作交付。没有启动时重放旧工作、旧交办或历史修复请求的逻辑。

## 上线合并记录（版本 54454cad 排队后与当前项目合并）

发布服务在 6 个文件留下 13 处三方冲突（`SWITCHBOARD_CURRENT` 为当前项目、`SWITCHBOARD_BASE` 为共同起点、`SWITCHBOARD_DELIVERY` 为本交付）。全部逐块叠加双方意图，未整文件选边；当前项目未提交的改动（`startDetached`、`task_project` 的 `fromProjectId`、`/tasks/:id/runs` 与 `/board/:id/answer` 抽成函数并走 `commit(after)` 延迟副作用、`startRun` 的 `instruction`）全部保留。

| 位置 | 合并结果 |
| --- | --- |
| `src/mail-work.ts` `workReference` | 当前项目的 `m.work` 边界优先，其后依次取本交付的 `repairTaskId`、交办卡 `taskId`；双方都改用 `targetText`。 |
| `src/mail.ts` `wake()` | 先按本交付解析**环境修复请求**（本句编号/标题优先，歧义直接回执），再走当前项目的**本地查找**（不调模型），最后才交给模型。`localWork` 对修复请求返回空，避免「继续」被当作本地「按答复继续」回执而让负责人继续缺项目。 |
| `src/mail.ts` `localWork` 路由 | 「工作台」含「工作」：当前项目的动词/搜索规则会把「推进工作台验收流程改进…」「改进库存查询项目的工作台验收流程」判成对现有工作的操作或搜索并直接回执，A 段交办将到不了模型。现增加窄否决：提到工作台自身、非直接搜索、非状态词、非疑问、且不含归档/转交/停止/答复等明确控制动词时不本地答复。`查工作：…`、进度/状态、「把工作台验收流程改进转交给青禾」、「验收工作 #5」仍本地处理。 |
| `src/mail-work.ts` / `src/environment.ts` | `repairRequest` 的纯分类逻辑移到浏览器可打包的 `mail-work.ts`，`environment.ts` 原位再导出；服务端 POST、`wake` 与前端 `localOnly` 提示共用同一判定。 |
| `src/management.ts` | 保留本交付的 `task_repair_environment`，`task_project` 采用当前项目带 `fromProjectId` 的版本。 |
| `src/server.ts` `listTasks` | 同时输出 `startDetached`、`advanceProject` 与每条待答复的 `developmentProjectId`。 |
| `src/server.ts` `startRun` | 当前项目的函数与幂等结构不变；在排程前解析 `developmentProject`，按 `effectiveId` 校验 `projectId`，需要时 `attachDevelopment`。 |
| `src/server.ts` `answerQuestion` | 当前项目的函数结构不变；叠加 `environmentResolvedAt IS NULL`、`answerProject`、`noRestart`/`independentChoice` 否决、`developmentProjectId` 校验与 `scheduleDevelopment`。 |
| `web/board.tsx` | 答复区按 `developmentProjectId` 显示「新隔离副本」或「需先核对」，否则沿用当前项目的「不是当前归属」提示；推进弹窗显示「启动时关联工作台项目」。合并工具在标记外留下两个 `projectId` 声明，已改为打开表单时冻结（含待关联项目），与当前项目「过期表单由服务端拒绝」的意图一致。 |
| `README.md` | 两段新增说明并存。 |

本轮验证：`npm run check`、`npm run build` 通过；Playwright 14/14（本交付 4、当前项目私聊处理已有工作 4、既有交办 6），已读 1360/390 推进弹窗与 390 交办卡截图；`test/mail-work.test.ts` 新增 1 项纯函数回归固化上述路由（5/5）。全量 `node --test test/*.test.ts` 143 项：121 通过，10 跳过，12 失败——其中 11 项为嵌套 `bwrap` 限制（10 项直接报 ENOSPC，`collaboration.test.ts:69` 因执行在咨询前失败而没有信件），1 项 `release-merge.test.ts:56` 为 4 路并发下 git 子进程 `EPIPE` 偶发（单独及 2 路并发 13/13 通过，该模块不在合并文件内）。`test/workbench.test.ts` 25 项：22 通过，3 项真实隔离跳过，与合并前一致。宿主补验命令同上节。
