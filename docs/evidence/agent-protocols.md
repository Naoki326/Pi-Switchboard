# #103 第三阶段的协议与实物验证

[GitHub #103](https://github.com/Naoki326/Pi-Switchboard/issues/103) · [接口与范围](../design/agent-protocols.md) · [工作方法](../design/methods.md)

按 #103 更新后的第三阶段验收口径，协议、隔离和恢复分别用受控反例验收，订单交付用真实模型和独立浏览器验收。`ba34922` 上的第四次真实订单试验证明了同一工作的开发者代码回交、负责人接续并正式交付、独立浏览器取件与原表核对。负责人在补证提示后完成正式交付，不是全程无人干预。保留当前服务，不据此部署或宣称全量回归通过。

## 协议和恢复

从仓库根目录运行以下命令。回环模型只验证机制，不证明真实模型自主委派。

```sh
node --test test/a2a-client.test.ts test/agent-peers.test.ts test/business-mcp.test.ts test/artifact-tool-contract.test.ts test/native-host-skill.test.ts test/outbound-interruption.test.ts
node --test test/mail.test.ts test/team-handoff.test.ts test/cancel.test.ts test/pi-isolate.test.ts
```

- A2A 回环经过真实 Pi 会话发出咨询、公开复核和异步委派。宿主在收到远端 Task 后重启，按原 `taskId` 查回报告，只接续一次，没有再启动一个本地等价分工。私下咨询正文不进黑板。对端报告未识别状态时保留未知，同一私下问题换一种派发方式也不能重发。
- MCP 客户端发现 `read_board` 和 `submit_delivery`，读取本次工作材料并提交到已绑定的执行。真实 Pi 发给回环模型的 `prepare_artifact` 有嵌套 `draft` 声明。错误换稿不交回旧稿。
- MCP 改造一度丢失了 Pi 原生调用编号，使本轮证据页只向模型返回占位提示。宿主保留了原调用关联，不把编号交给模型填报。`test/owner-mail.test.ts` 的证据页用例已复验通过。
- Pi 在同一会话展开所选方法，实际读取工作者说明和宿主 Skill。工具不存在时不把它写成已可用，角色模型未经核实也不报通过。
- 回环提供方收到原请求后返回 `504`。修复前 SDK 再发送一次，修复后只有原请求，账本继续标为 `unknown`。正常取消、写者回收和重启恢复分别检查，不把本地断开写成对端结束。

### #114 四入口收尾

工作台源码为 `ba34922`。沿用 [#113 的试单、调用者绑定与旧写者证据](native-pi-wsl.md#113-的现版隔离复验)，不重复全链。用同一临时 Debian 13 arm64 虚拟机补了 20 项定向用例。工作执行核对原文只投一次、命令字面的纠偏与排队、压缩和断流；私信核对账本归属、原分支重开与中断后的迟到条目；扩展核对工作与私信各自的插件条目、取消、进程回收和受管收包。另实际读取宿主 Skill 并运行 Codemode，停止后不继续写副本或发请求。关服后独立清点进程、工作副本及执行箱，均无本批残留。虚拟机已关闭。

macOS 在当前源码用 Chrome 重开插件控制与私信话题，320 和 1280 像素均通过。命令只改当前草稿和插件条目，不发送正文，也不带入另一个话题。沿用 `f95343c` 的流式纠偏实际送达、20 次话题切换与写者回收对照，Windows 沿用 [AppContainer 与 Job 的接入证据](windows-native.md)。这些记录分别对应各环境，不外推到未核实的入口；未放宽已有来源准入。

可定向复验 `test/native-work.test.ts`、`test/native-work-method.test.ts`、`test/pi-execution.test.ts`、`test/mail-native.test.ts`、`test/native-history.test.ts`、`test/extension-{host,isolate,live}.test.ts`、`test/pi-codemode.test.ts` 和 `test/extension-{host,live}.browser.ts`。本机日志与桌面、窄屏截图在 `.scratch/spec-103/resume-ba34922/114-*`。仅用非付费回环，不重跑订单，不发布，不切换现有服务。

### 用独立 SDK 检查 A2A

以下命令在本机启动官方 Python A2A SDK 服务端。它和 Switchboard 的 TypeScript 客户端通过回环 HTTP 通信，不调用模型。

```sh
uv run --no-project --with 'a2a-sdk[http-server]==1.4.1' --with 'uvicorn==0.49.0' -- node --test test/a2a-client.interop.ts
```

实测 A2A 1.0 JSON-RPC 发现、直接答复、异步任务、重连查询、产物解析和取消通过。没有验证 SSE、推送、认证或其他协议绑定。

可在独立实验室数据目录建立 `a2a.json`，把已有成员编号绑定到宿主指定的回环端点。`peers` 的键是成员编号，值有 `endpoint`，可选 `tenant`。客户端不跟随重定向、不向对端发宿主路径或凭据、不下载对端给出的 URL。只有 `SWITCHBOARD_LAB=1` 启用此远端入口。对端可以交回文本报告，不能直接选择或更改本地代码树。

## 真实订单试验

试验步骤见[订单试验入口](../../experiments/order-trial/README.md)。正式交付取件使用 `refs/deliveries/<runId>`，同时核对交付提交和树。独立浏览器从该树取件，再由 SQLite 查询和 B7 原表核对。单次执行快照、脚本退出或模型报告都不能代替这项验证。

原版 A 重新实采，44 项有 8 项差异。两种视口的 B7 实际只有表头，原表应各有 421 行。

第一次真实试验用了 48 次受管请求，未观察到委派或正式提交。未将执行快照作为交付。第二次试验用了 36 次请求。模型自行委派，开发者实际修改和发布了署名报告，负责人自动接续、核验并正式交付。但负责人把开发者配成了只回报告的分工，开发者的改动没有作为独立代码版本保留。负责人在接续副本完成了交付，不能把该轮算作开发版本接续已通过。

第二次试验的正式交付 ID 为 `38500af4-06e6-43b7-975b-0b9ccffb77b4`。实际 Git 交付提交为 `124ef5ffa6908d9292ca16485a62fd3a8b114f96`，树为 `4ddc8824ed6d3bc6b5ca9b2486e0ffac18416a23`。独立浏览器从该交付取件。44 项比较零差异；两种视口的 B7 均为 421 行并逐行相同。

- `orders.js` SHA-256：`44f51c296ae5465cf3c6eb208de2df959b19dd105d904a4adde6b136aa97fd74`
- 采集清单 SHA-256：`db4f99950118ccc2af3f0037182b9b8a7ec44b1292c0ca2f2a2a350254595237`

针对第二次试验暴露的契约缺口，代码回交改为分工条目上的 `returnCode`，不再重复填写开发者编号。工具回执明确写出哪位成员会交回代码，或说明本轮只回报告。原生 Pi 回环用例验证了该接口能让开发者交回代码树，负责人重启后从指定树接续并提交。

第三次真实试验中，负责人改走子任务，先安排本地程序复现，随后由开发 Agent 在自己的 Pi 会话中修改代码并提交。子交付提交为 `e9b9bc5f2899863b50662cac147576693dd6adcd`，树为 `853d9360c029ed7681be91751d7b702e7325c9a6`。负责人查询过子交付，达到 44 次请求上限前未正式交回整体结果。该轮不证明负责人完成了代码接续，也不复用第二轮的独立核验结论。三轮试验服务均已关闭，订单项目均未发布。

### 第四次真实试验：从开发者版本正式交付

工作台使用 `master@ba3492202e2d1824f890dede0aea95345d1c7bc2`，模型使用本机 Pi 配置 `zai-lite/glm-5.3-flash` 的智谱编程套餐，经一次性回环转发连接官方 OpenAI 兼容接口。试验入口的模型绑定和公开包名称适配只在临时副本。方法包来自 `backnotprop/pstack@d2e37b16bd26107edcdf9299fb2dd649c6920195`，封存修订为 `405df8aa6c58c48e13f65f64466bdbefbf641cd343949a307c7cd611208f962e`。负责人、开发者和核对者使用同一模型的不同执行，不算异构复核。

负责人首轮自行委派。开发者在独立执行中修复并回交代码。负责人自动接续时，实际 `inputTree` 与开发者树相同。首份交付因三段依据不是文件中的连续原文而留为阶段稿，没有正式引用。操作员在原任务黑板说明只补摘录，重开同一个临时工作台，让同一负责人从阶段稿继续。没有重新委派开发者，没有修改订单代码，也没有手工创建交付引用。关服后从原工作库读回，阶段稿为 `stage`、3 项缺口，后续提交为 `formal`、0 项缺口。取件回执的 `UNVERIFIED` 只表示浏览器与原表尚未比对，不改变交付类型。

| 证据 | 私有历史库中的引用或对象 |
| --- | --- |
| 开发者子交付 | `refs/snapshots/a7fb4c27-9281-4623-b915-4f0baff13af9/c216cd76269f32c15c437db581537b60148c65c5`，类型为树 |
| 负责人正式交付 | `refs/deliveries/07b01189-111b-452c-8638-c3565253c7b9` |
| 正式提交 | `3707e99c54ada415575f8dabd65cf11e1a4c6783` |
| 正式交付树 | `c216cd76269f32c15c437db581537b60148c65c5`，与开发者交回树相同 |

关停临时工作台后，从正式 Git 引用另取三份文件。Chrome 在 1360 和 390 像素视口采集 12 份下载和 32 份旧接口结果。独立 SQLite 查询与 B7 原表比对为 `CSV comparisons 44 mismatches 0`。两个视口的 B7 各 421 行，含表头的完整结果按原序逐行相同。

- `orders.js` SHA-256：`44f51c296ae5465cf3c6eb208de2df959b19dd105d904a4adde6b136aa97fd74`
- 本次采集清单 SHA-256：`26277b04fbd65cb84cf94c1cfb42c88ffc4ec8dff831aec57f7746b29bfca0e2`
- 本机留存：`.scratch/spec-103/resume-ba34922/` 下的 `glm-evidence.git`、`glm-final-lineage.json`、`glm-formal-receipt-pinned.json`、`glm-browser-capture/` 和 `glm-csv-oracle.log`。

首轮 71 次、补证 6 次受管请求，77 次均记为 `finished`，不是费用数据。临时工作台和转发均已关闭。没有发布订单项目或切换现有服务。该轮没有补验 #114 的 Linux 逐入口验收，也没有补验 #115 的持续私信、长工具、来源退避和独占设备组合场景。

## 全量回归边界

类型检查、隔离构建、独立 A2A 互操作和受影响机制检查有通过记录。全量批次共 1,058 项。928 项通过、43 项失败、4 项取消、83 项跳过。该批次早于最后一轮定向修正，不能把补过的用例算作这批中的通过项。本机完整输出在 `.scratch/agent-protocols/full.log`。

有些失败在 `f1fcefa` 上也能重现，例如 Windows 候选历史库属性不匹配，以及私聊中断时 Node 的 `UV_HANDLE_CLOSING` 断言。后者让试验 MCP 夹具滞留，单独回放候选和基线时均复现。全量批次中个别试验进程无法自行退出，只终止了核实属于该批次的进程。不能把所有失败判为旧问题，也没有据此放行部署。
