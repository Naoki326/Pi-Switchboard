# Switchboard 的 Agent 协作、工具与 Skill 转化建议

本文先记录 `5b53a06` 时的接口盘点和迁移依据。候选实现与验证范围见[实施记录](#实施记录)。目标是让负责人能交出工作、收回可验证的版本并独立交付。

## 建议的分工

- **A2A 管对方承接了什么。** 面向独立 Agent 的咨询、委派、复核和回传使用 [A2A 1.0](https://a2a-protocol.org/v1.0.0/specification) 的消息、任务和产物语义。对外互操作时实现标准协议绑定；同一宿主的本地分工先走原事务和调度，不为每个临时工作者架设网络服务。只共用字段不等于兼容 A2A。
- **MCP 管本次能做什么。** 成员查工作、读证据、记计划、提交成果时使用同一套工具契约。宿主可以把当前最相关的工具直接注册为有类型的 Pi 工具；模型不必手写 MCP 或 A2A 报文。跨 Agent 请求也可以由模型调用一个委派工具发起，工具背后由宿主选择本地执行或 A2A，只有一处派发。
- **Skill 管何时、为何、怎样用。** 介绍本次有哪些能力、怎样选、何时结束本轮、失败后查什么。不是唯一的参数规范，也不是重启后继续执行的状态存储。A2A Agent Card 中的 `AgentSkill` 是对外能力描述，不是可加载的 `SKILL.md`。
- **宿主管事实。** 现行要求、负责人、业务版本、会话、工作副本、动作账本、停止回收、正式交付和用户明确要求的判断仍由 Switchboard 核实。浏览器和工作台自身的内部接口不必改走 MCP。依据：[产品目标](../../GOAL.md)、[工作方法](methods.md)、[完成条件](../adr/0015-completion-without-routine-acceptance.md)、[作品连续性](../adr/0017-artifact-continuity.md)。

## 现有接口盘点

[Pi 工具入口](../../src/pi-tools.ts#L14)列了 33 个宿主业务工具名，不等于每轮模型都看见 33 个。另有副本操作、Codemode、生图、插件和 MCP。工作与私聊按场景装配，见 [pi.ts](../../src/pi.ts#L84)、[mail.ts](../../src/mail.ts#L148)、[pi-business.ts](../../src/pi-business.ts#L130)。以下按实际名字列全这 33 项。迁移指移动协议适配位置，不是另写一套业务实现。

| 当前工具 | 建议去向 | 需要保留或改变的行为 |
| --- | --- | --- |
| `consult` | A2A 定向消息 | 只发必要问题，私下回信；兼容直接 `Message` 与异步 `Task`，不把私信写到共享黑板。 |
| `request_review` | A2A 复核委托 | 绑定被核对的版本、主张和验证要求。宿主按现有公开复核规则记录依据、署名和分歧；不等于采用或验收。 |
| `dispatch_team` | 委派入口，本地调度或 A2A | 模型指定成员、目标、希望交回的内容；宿主固定输入、方法和接续点。保留同轮多项分工、开发版本回交和定向咨询的区别。 |
| `read_board`、`read_plan`、`read_children` | MCP 查询工具，固定原件可作 Resource | 保留分支、版本、分页与范围。共享黑板是公共记录，不向每个成员重复发送 A2A 消息。 |
| `post_board`、`plan_work`、`manage_work`、`task_dependencies`、`verify_requirement` | MCP 工作工具 | 建档、选择起点、记证据与接续是本地业务决定；只有实际委托他人时才走协作入口。 |
| `review_child`、`revise_child`、`integrate_candidate`、`conclude_overall` | MCP 采用与集成工具 | 采用的版本、内容、用途和联调证据留在父工作。返修若需委派，由同一宿主调度，模型不再另发一次。 |
| `prepare_artifact`、`prepare_handback`、`check_artifact_view`、`artifact_help` | MCP 作品工具；格式示例可作 Resource | 区分独立作品和分工材料。代码已有副本时不要求包装成文稿。工具声明表达实际对象结构，宿主从选定文件核算长度和摘要。 |
| `submit_delivery`、`complete_task`、`deliver_feedback`、`verify_feedback`、`record_documentation` | MCP 交付与核对工具 | 正式交付、阶段稿、负责人完成判断、答复意见、文档证据是不同事实；不能随 A2A `completed` 自动完成工作。 |
| `read_mail_attachment`、`read_reference`、`read_work_brief`、`read_owner_evidence`、`read_work_records` | MCP 查询工具及版本化 Resource | 只解析本次可用的材料，返回原件、片段或可解引用的标识；不传宿主路径。 |
| `cite_reference`、`prepare_handoff`、`ask_human` | MCP 业务工具 | 保留引用位置、交办提议和待答问题。向人提问不是向另一个 Agent 派发；不能把对方的 `input-required` 一律转给用户。 |
| `load_skill` | Pi 方法加载 | 继续区分普通技能、明确选择的方法包和只读配套材料。加载工具本身不依赖先读另一份 Skill。 |

源码依据：[协作](../../src/coordination.ts#L54)、[黑板](../../src/run-context.ts#L43)、[子交付](../../src/adoption-tools.ts)、[作品](../../src/artifacts/tools.ts)、[交付](../../src/submission-tool.ts)、[完成判断](../../src/completion.ts#L31)、[意见](../../src/feedback-tools.ts)、[对话引用](../../src/mail-references.ts)。

**其余原生工具。** `read`、`ls`、`grep`、`edit`、`write`、`bash` 已绑定隔离副本，`read` 还分流到只读方法包；`codemode` 由 Pi 原生提供。保留这些入口，避免切成一套可读取宿主目录的新工具。`image_gen`、扩展和外部专业工具若确需跨客户端共享，可在原执行实现外适配 MCP，不能绕开隔离、用量与动作账本。见 [副本工具](../../src/pi-tools.ts#L28)、[原生派发](../../src/pi-execution.ts#L99)、[方法读取](../../src/pi-execution.ts#L397)。

### 已有 MCP 不要重建

[内置 `pi-switchboard`](../../src/control-mcp.ts#L13) 是每次会话独立的内存传输，处理初始化、发现、调用和取消，不是对外监听的服务。用仓库已安装的 `@earendil-works/pi-mcp` 连接无业务会话的发现端，实际得到 **38 个唯一工具名，38 份输入声明，0 份输出声明**；库的 `LATEST_PROTOCOL_VERSION` 是 `2025-11-25`。这不是实际执行者的可见清单。可在仓库根目录只读复核，不调用模型：

```sh
node --input-type=module -e "import {McpClient,LATEST_PROTOCOL_VERSION} from '@earendil-works/pi-mcp'; import {controlTransport} from './src/control-mcp.ts'; const c=new McpClient({name:'catalog-read',version:'1'}); await c.connect(await controlTransport()); try { const t=await c.listTools(); console.log(LATEST_PROTOCOL_VERSION,new Set(t.map(x=>x.name)).size,t.filter(x=>x.inputSchema).length,t.filter(x=>x.outputSchema).length) } finally { await c.close() }"
```

[管理命令](../../src/management.ts#L139)与上表分开计算：

| 场景 | 已有 MCP 工具 |
| --- | --- |
| 可用管理会话共有 10 项 | `storage_status`、`agent_list`、`agent_get`、`capability_list`、`task_get`、`agent_create`、`agent_trial`、`agent_update`、`task_report`、`task_create` |
| 仅独立私聊的管理与项目操作 | `storage_clean`、`storage_policy`、`agent_remove`、`capability_toggle`、`project_list`、`project_push` |
| 仅独立私聊的检索、处置、调度 | `task_search`、`mail_inspect`、`mail_dispose`、`task_team`、`task_start`、`task_followup`、`task_stop` |
| 仅独立私聊的工作记录和生命周期 | `task_board`、`task_post`、`task_answer`、`task_archive`、`task_repair_environment`（需本次有修复计划）、`task_project`、`task_reject`、`task_accept` |
| 仅独立私聊的自动化 | `automation_list`、`workflow_get`、`workflow_save`、`workflow_start`、`workflow_control`、`event_get`、`event_save` |

工作执行仅在装配管理上下文时取得共有项，不能把私聊里的 `task_start` 当作执行内 `dispatch_team` 的别名。`task_board` 和 `read_board` 可以共享底层查询，但后者还要按当前分支查历史和差异。`task_team` 改责任归属，委派不改负责人。不可直接合并。

[当前 MCP 客户端](../../src/mcp.ts#L119)向模型给出 `mcp_list` 和 `mcp_call`。后者的 `args` 是开放对象，真正的参数结构要另查。**不建议把 33 项全部塞进这个通用入口。** 保留它用于按需发现长尾工具；当前明确需要的委派、交付等，从相同声明生成具名 Pi 调用，保留具体输入结构，避免同一动作在同一轮有两个独立执行入口。内置管理命令走管理会话和既有写入路径，不能把普通协作直接改成管理命令。工作工具应绑定本次 `Run` 的上下文与原事务，不能让模型自填执行者、工作目录或会话身份。

## 三个必须处理的差异

### 1. 委派不是即时发包

当前 `dispatch_team` 先写 `team.plan`，工具成功仅表示**已记录安排**；本轮成功结束才由 [server.ts](../../src/server.ts#L413) 调用 [arrange](../../src/server.ts#L1750) 复查负责人、成员、修订并调度。`consult` 则[立即登记并等待回信](../../src/mail.ts#L466)。如果给 `dispatch_team` 套一层立即发送的客户端，旧负责人退出或本轮失败仍可能产生远端工作。

建议保留本地事务：在原派发生效点为每项远端委托保存待发送记录，提交后由宿主发送。一个目标只选本地或远端一种执行方式。收到 `Task` 后保留对端身份、协议版本、`contextId`、`taskId` 和本地分工标识；收到直接 `Message` 则按一次回报处理，不虚构任务。远端只拿到明确交出的输入版本和必要材料，不传 Pi 会话或本地绝对路径。接收方靠自己的运行环境解析材料，不能把本机 `worker.md` 路径照搬过去。

[A2A 规范 §3.1、§3.3.1、§4](https://a2a-protocol.org/v1.0.0/specification) 中 `SendMessage` 的幂等性是可选的。持久化发送意图和 `messageId`，回执不明时先对账；对端不支持去重且没拿到任务号时保留未知，不盲目重发。已知任务号用 `GetTask` 核对，活跃任务可再订阅；取消请求不等于已取消。沿用[分工接续](../../src/team-rounds.ts#L71)与[动作记录](../../src/run-actions.ts#L137)，迟到或重复回报不能再次恢复父分支。不要再让 MCP Tasks 或 Skill 各维护一次等待。

A2A `Task` 是对端承接的一份委托，不是 Switchboard 长期 `Task`，也不要求一对一对应本地 `Run`；`contextId` 不是 Pi Session。A2A `Artifact` 是交换材料，需由宿主核实版本、来源和实际内容后才可成为本地交付依据。标准协议不要求对方暴露内部对话、工作树或完整工具历史。

### 2. MCP 必须传递真实契约，而不只是换传输

订单实验中代码已有固定副本，模型却调用 36 次 `prepare_artifact`，其中 30 次得到 `$: 需要 JSON 对象`。未保留这 30 次的完整参数，不能断定具体是哪种序列化错误。[声明](../../src/artifacts/tools.ts#L40)中 `draft` 为 `Type.Unknown()`，[解析器](../../src/artifacts/contract.ts#L132)却要求对象；[暂存](../../src/artifacts/finalize.ts#L8)新尝试会先清空旧稿。把校验前移时要测试失败换稿不能误交旧稿，不能只在 MCP 外层拦截后就算修复。

- 代码交付沿用 `submit_delivery({report,evidence})`，宿主固定本次副本或已选候选；只有另有独立作品时才走作品工具。提交回执先表示已记录，正常收束并核对版本后才能报告正式交付。`complete_task` 仍由负责人判断。
- 独立作品按现有合同描述 `draft` 对象、区块、资源引用；格式示例不替代 Schema。统一生成 Pi 声明和 MCP `inputSchema`，测试供应商实际收到的嵌套结构。执行错误用 `isError` 加可操作说明，如“`draft` 需要对象；若仅交代码，使用 `submit_delivery`”。不能从无效稿静默回退，也不能让平台代模型作出交付判断。
- 当前 [controlTransport](../../src/control-mcp.ts#L56) 返回文本化 JSON，现有 [通用调用](../../src/mcp.ts#L161) 遇错会抛出字符串。新工具可逐步增加 `outputSchema`、`structuredContent` 及简短文字，保留错误定位。固定版本资料需要跨客户端读取时再增加 `resources/read`，不能假设现在已支持。依据：[MCP Tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)、[Resources](https://modelcontextprotocol.io/specification/2025-11-25/server/resources)。

### 3. 只安装辅助 Skill，pstack 可能根本读不到

[pi-business.ts](../../src/pi-business.ts#L130) 在显式选择方法时禁用普通 `load_skill`，而 [pi-execution.ts](../../src/pi-execution.ts#L397) 只为本次方法绑定只读入口。不要靠再装一个同名单文件或修改全局 pstack 来覆盖。

建议用一份版本化的宿主使用说明，把短小的适配提示随实际工具清单交给本轮 Pi，细节按需读。可将完整说明组织为配套 Skill，随选定方法固定引用，纳入环境指纹；不重新触发方法、不让其他方法混入。普通会话保留按需加载。参考 [Agent Skills 渐进披露](https://agentskills.io/specification#progressive-disclosure)。

| 指导主题 | 模型需要知道 | 平台负责，不写成模型操作步骤 |
| --- | --- | --- |
| 分工 | 方法所说的 `Task` / `Agent` 若要独立接手，本环境用 `dispatch_team`；代码回交在对应分工设 `returnCode: true`，登记后结束本轮。只问意见用 `consult`。 | 固定版本、恢复父分支、派发去重、对接 A2A。没有独立工作者能力时明确缺口，不假装已委派。 |
| 交付 | 区分代码、报告、独立作品和分工材料。样例说明如何提交，什么情况下不应暂存。 | 核对代码树、附件摘要、提交与完成事实。 |
| 核验 | 对原始输入和实际取回的结果做独立比较，不用假设的预期值替代原始材料。 | 在当前副本暴露可用工具和证据引用，不把订单规则写进通用平台。 |

## 实施顺序与可判定的结果

1. **先修可观测性和现有契约。** 保留脱敏参数形状、工具声明版本、失败字段、取消与收束事件。正常超时走停止与会话交接；宿主崩溃后按可恢复证据标中断，不虚构完整对话。用正确对象、错误类型、失败换稿、仅代码交付做回归。不需要先上 A2A。
2. **同一业务实现，验证两个入口。** 先选只读 `read_plan` 和写入 `submit_delivery`，核对 Pi 直调和 MCP 调用得到相同可见范围、快照与结果；同一动作只有一次副作用。将辅助说明与 pstack 一起实测，不把工作台完整管理目录塞进每次请求。再按上表迁移其余工具。
3. **先用 `consult` 验证标准 A2A 对端。** 以独立实现互通为准：能力发现、直接答复、异步等待、断线取回、取消与迟到回报。再接 `request_review` 和带版本回交的 `dispatch_team`。没有第二个真实执行环境时，优先保留本地调度，不据此宣称协议互通。
4. **用同一任务做对照。** 固定 GLM 5.3、原版 A、pstack 修订、角色与验收条件，分别比较原接口、改进契约和配套 Skill，再单独验证跨 Agent 路径。要求真实负责人发起分工，工作者实际读取原修订、独立修改并回交，重启后父分支接续一次，正式提交后按交付版本下载；44 项比较零差异，两种视口 B7 均与原表 421 行逐行一致。记录重复错误、工具调用、用量和人工救场次数。测试脚本不得代派、代交，执行快照通过不算正式交付。见 [T33–T34](implementation-tickets.md#L385) 和[独立核验](../../experiments/order-export/README.md)。

## 实施记录

- **MCP。** 会话只注册本次已装配的业务工具。Pi 从内存 MCP 端发现具名声明，再经该端调用同一个业务实现。现有管理工具使用同一套 MCP 消息处理，原有业务范围不变。`mcp_list` 和 `mcp_call` 仍用于管理和外接服务，不重复提供本轮具名业务工具。`load_skill` 和副本文件、命令、Codemode 仍由 Pi 承接。`submit_delivery` 的 `recorded` 回执明确表示登记，不表示封存完成。
- **A2A。** 本地委派把 A2A 消息交给原调度器，回传包括任务状态和候选树引用，不为每个工作者启动 HTTP 服务。实验室宿主可把已有成员绑定到 A2A 1.0 JSON-RPC 对端。咨询、复核和跨轮委派共用同一消息路径；回执不明不重发，已知 Task 用 `GetTask` 核对。停止先撤下本地等待，再按原 Task 发出取消，未确认时不记为对端已停。对端报告是资料，不会自动导入附件、代码或正式交付。
- **配套 Skill。** [宿主 Skill](../../src/skills/switchboard-host/SKILL.md) 单独固定修订。只提示本轮可使用的操作，Pi 按需加载。显式选择的第三方方法仍使用原入口、资源和工作者约定。宿主不替模型选择专业步骤。
- **作品换稿。** `draft` 使用嵌套对象声明。一次阶段稿换稿在验证新稿前先撤下旧稿，失败后不能用旧稿静默交付。代码或执行报告不必包装成作品。

详见 [#103 第三阶段验证记录](../evidence/agent-protocols.md)。