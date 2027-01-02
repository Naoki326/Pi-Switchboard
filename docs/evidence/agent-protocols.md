# #103 第三阶段的协议与实物验证

[GitHub #103](https://github.com/Naoki326/Pi-Switchboard/issues/103) · [接口与范围](../design/agent-protocols.md) · [工作方法](../design/methods.md)

第三阶段未整体验收。协议、恢复和代码版本接续有回环证据；三次真实试验中，没有一次同时证明开发者版本接续、负责人正式交付和独立实物核验。保留当前服务，不按已通过部署。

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

## 全量回归边界

类型检查、隔离构建、独立 A2A 互操作和受影响机制检查有通过记录。全量批次共 1,058 项。928 项通过、43 项失败、4 项取消、83 项跳过。该批次早于最后一轮定向修正，不能把补过的用例算作这批中的通过项。本机完整输出在 `.scratch/agent-protocols/full.log`。

有些失败在 `f1fcefa` 上也能重现，例如 Windows 候选历史库属性不匹配，以及私聊中断时 Node 的 `UV_HANDLE_CLOSING` 断言。后者让试验 MCP 夹具滞留，单独回放候选和基线时均复现。全量批次中个别试验进程无法自行退出，只终止了核实属于该批次的进程。不能把所有失败判为旧问题，也没有据此放行部署。
