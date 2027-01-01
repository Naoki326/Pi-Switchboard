# 证据与能力边界

[设计入口](README.md) · [方法宿主](methods.md) · [现状评估](assessment.md)

以下区分作者自述、公开源码、本地 SDK 实验和当前工作台实测。它们没有任何一项单独证明真实团队已经能够无人值守生产。仓库基线为 `1443fad`，Pi 包为 `@earendil-works/pi-coding-agent` 1.11.0，隔离实验使用 Node.js 26.15.1。公开 pstack 固定到 `cursor/plugins@6806285`。本机 Pi 适配包的名称带 `pstack-` 前缀，不假定与公开包逐字相同。

## 公开材料支持什么

| 来源 | 直接依据 | 对设计的影响和限度 |
| --- | --- | --- |
| Lauren Tan [演讲及字幕](https://ai.engineer/talks/O_zcc6Xl12g-all-code-is-slop-except-mine)，[约 10:35](https://youtu.be/O_zcc6Xl12g?t=635)、[12:05](https://youtu.be/O_zcc6Xl12g?t=725)、[15:05](https://youtu.be/O_zcc6Xl12g?t=905) | 复用工具节约 token，大量投入用于验证；先让生产和纠错可靠，再自动化触发 | 不把无限消耗或并发数量当作价值。演讲中的具体 token 比例引用他人，不是她本人的精确统计 |
| [演讲中的发版案例](https://youtu.be/O_zcc6Xl12g?t=981)、[Cursor Projects](https://cursor.com/blog/projects#gardening)、[Grok Bot](https://grok.com/news/grok-bot-1-0) | 发版后实际使用应用寻找问题；协调者可订阅变化、按时检查、跟进未结事项 | 支持将长期职责与实际执行分开思考。团队自述与产品说明不能证明内部算法，也不要求复制自动合并策略 |
| [pstack 自主执行手册](https://github.com/cursor/plugins/blob/6806285baa693aa11896f68bdb1b9d12d54ff779/pstack/skills/poteto-mode/playbooks/autonomous-run.md)和[无人值守指南](https://github.com/cursor/plugins/blob/6806285baa693aa11896f68bdb1b9d12d54ff779/pstack/docs/guide/07-overnight.md) | 方法定义结束条件和验证，宿主提供唤醒。能在任务中主动处理相关缺口 | 不需要把每一步转成平台规则，也不能仅加载手册就声称拥有调度器 |
| [Benny](https://github.com/cursor/plugins/blob/6806285baa693aa11896f68bdb1b9d12d54ff779/pstack/automations/benny/FOR_AGENTS.md)与 [make-bot-ui](https://github.com/cursor/plugins/blob/6806285baa693aa11896f68bdb1b9d12d54ff779/pstack/skills/make-bot-ui/SKILL.md) | 对外部反馈先分诊、查重、查已有修复。页面操作也可唤醒 Bot | 一条消息和一件要解决的事并不等价。Benny 需要宿主配置，不是安装技能即常驻 |
| [创建验证技能](https://github.com/cursor/plugins/blob/6806285baa693aa11896f68bdb1b9d12d54ff779/pstack/skills/create-verification-skill/SKILL.md)、[方法演进指南](https://github.com/cursor/plugins/blob/6806285baa693aa11896f68bdb1b9d12d54ff779/pstack/docs/guide/09-make-it-yours.md) | 真实操作和副作用证据、提炼经验、消除反复错误、对比方法效果 | Skill 需要工具和独立反馈。动画审片与调研举证是 Switchboard 的设计推演，并非 pstack 已提供的领域能力 |

## Pi SDK 的隔离对照

**疑问。** 工作台里手动模式未展开，究竟是 Pi 不支持手动技能，还是接入方式不同？

**方法。** 单独加载本机 `pstack-poteto-mode/SKILL.md`，保留 `disable-model-invocation: true`。禁用默认目录扫描，将 `loadSkills` 的完整结果交给 `ResourceLoader.getSkills()`。使用内存设置及会话、离线模型占位，在 `session.agent.prompt` 收到已处理的消息时截获并停止，不请求模型。将技能块与去掉头部并去除首尾空白后的入口原文比较，检查文件位置、基目录和参数。另从该基目录用 SDK 的 `createReadTool` 核对配套文件。未读正式配置，未连接正式服务。

| 调用 | 捕获结果 |
| --- | --- |
| 自动技能描述列表 | 不展示手动技能；完整资源列表仍有该技能 |
| `prompt` 传普通文字 `poteto CHECK` | 保留原文 |
| `prompt` 传 `/skill:pstack-poteto-mode CHECK` | 技能正文匹配，保留原路径、基目录和参数 |
| 在命令前加背景行，或只用换行分隔技能名与参数 | 两种输入都未展开。该版实现要求命令从输入的第一个字符开始，用第一个普通空格分隔参数 |
| `sendUserMessage` 传相同命令 | 默认未展开；显式选择 `expandPromptTemplates: true` 后匹配 |
| 按入口位置另读 `worker.md`、`playbooks/prototype.md`、`../pstack-unslop/SKILL.md` | 各文件与原件相符，不自动内联。读取来自实验脚本，不是模型自主查阅 |

**结论。** 没有必要为显式入口重写 Pi 的解析器。该版未知技能可以原样透传，不能拿函数返回就绪当作已经调用。隔离对照没有验证目标沙盒、生产配置、扩展冲突、模型遵循、工具可达性、子代理或完整工作手册。不能把全部消息的展开开关一律打开。

**可核对位置。** SDK 文档与示例查自宿主安装包，命令实现及实验核对的是项目依赖。以下路径均相对于各自的包根目录： `docs/sdk.md`、`docs/skills.md`、`docs/sessions.md`、`docs/security.md`、`docs/rpc.md`、`examples/sdk/04-skills.ts`、`examples/sdk/14-codemode-mcp.ts`。命令处理见 `dist/core/agent-session.js` 的 `_expandSkillCommand`、`sendUserMessage` 和 `dist/core/skills.js` 的 `formatSkillsForPrompt`。`examples/extensions/subagent/` 演示独立进程委派，不表示默认 SDK 会话已具备工作室的团队语义。

## 与现有工作台对照

**已实测，回环提供方。** 用仓库 [测试夹具](../../test/fixture.ts) 启动临时工作台、测试项目和模拟成员。比较的是程序真实发出的请求与回执，不是模型决策质量。以下步骤说明实验条件，不是产品操作要求。

- **入口。** 通过能力接口以停用状态导入同一原版模式。启用被拒绝，符合该入口面向自动加载的现状。先启用自包含的普通技能再私聊显式命令，首个模型请求有 `load_skill`，命令仍是普通文字。模拟成员另行调用普通技能能取回正文。见 [capabilities.ts](../../src/capabilities.ts)、[extensions.ts](../../src/extensions.ts)、[mail.ts](../../src/mail.ts) 和 [pi.ts](../../src/pi.ts)。
- **同一成员的不同入口。** 同一个工作室保留另一位可咨询同事，分别以单个成员步骤的 Webhook 流程和直接交办 `/api/tasks/advance` 启动同一成员。在独立工作与关联项目中，前者可咨询、请求复核和读取技能，后者的请求还包含 `dispatch_team`、`plan_work`、`manage_work`。这证明角色不同，不证明每个事件都需要这些工具。见 [server.ts](../../src/server.ts) 的 `mountWorkflows`、`schedule` 和 [coordination.ts](../../src/coordination.ts)。
- **投递与业务查重。** 向上述来源发送相同正文，用 A、A、B 作为投递号。前两次复用同一工作，第三次新建，两项工作都有模拟执行。未证明重复修改。参见 [events.ts](../../src/events.ts) 的 `receive` 与 [工作流测试](../../test/workflows.test.ts)。
- **初稿记录的复跑：3 项通过，0 项失败。** [接续测试](../../test/relay.test.ts)验证并行回报只唤醒原负责人，中间执行不能验收。[定时测试](../../test/events.test.ts)验证关页触发、重启只补最近一期、停用生效。[能力测试](../../test/capabilities.test.ts)验证重启保留能力、新工作和私信可按需读取普通技能。这些是现有实现的机制测试。复核命令如下。

```sh
node --test --test-timeout=45000 \
  --test-name-pattern='一次授权后并行分工|定时任务关页|能力设置重启保留' \
  test/relay.test.ts test/events.test.ts test/capabilities.test.ts
```

**既有个案。** 前一轮针对工作 #7 的本地隔离重放中，曾有负责人把编审通过的数量误作场号，也曾在没有调用记录时声称查过资料。这说明能收到资料不等于会准确判断。不据此推断其他工作都不能自主接续，也不把含私有材料的样本放进仓库。

## 本轮静态核对

以下核对项目依赖与工作区源码，没有请求模型或运行端到端生产。前文的实验、回环与历史个案仍按原有范围理解。

| 依据 | 能得出的结论 | 不能得出的结论 |
| --- | --- | --- |
| Pi 1.11.0 的 `dist/core/agent-session.js`，`prompt`、`sendUserMessage`、`_queueUserInput` | 直接调用 `steer` 和 `followUp` 经过的队列路径会尝试展开 Skill 和模板。首次 `prompt` 关闭展开不覆盖这些独立入口 | 不能据此声称现有工作台已发生错误调用，或普通引用适合直接走命令入口 |
| Pi 的 `docs/sdk.md`、`docs/rpc.md` 和 `dist/modes/rpc/rpc-mode.js` | SDK 需要装配所需扩展；RPC 的成功回执表示命令已处理，可能未启动执行 | 不能由接口存在判断完整方法可用，或断言 SDK 优于 RPC |
| [作品契约](../../src/artifacts/contract.ts)、[视图帮助](../../src/artifacts/view-help.ts) | 现有锚点含 `runId`，视图回传声明过的锚点 | 不能证明能够跨工作识别作品，或自由引用任意画面区域和时间范围 |
| [验收](../../src/acceptance.ts)、[采用](../../src/adoptions.ts) | 当前周期也用于判断子结果是否仍适用 | 取消通用验收不等于可以直接抹去所有历史区分 |
| [用量记录](../../src/usage.ts)、Pi 的 `docs/rpc-commands.md` 中的会话统计 | 已报告的消耗、部分成本及上下文使用情况可查 | 不能推断订阅剩余额度、刷新时机或其他应用的用量 |

## 方案审阅依据

以下记录初稿来源，不代表后续产品审议确认了宿主方案。三份独立草案分别强调长期职责发现缺口、常驻 Task、业务记录与隔离执行分离。一次独立评议（`claude-sonnet-5-5`）依据五项标准推荐最后一种，认为它的任期与 Pi 边界较具体，同时指出它没有充分处理错误反馈、迟到反证和无差距时的判断。评议者没有独立验证 Pi 参数。本文选择这份底稿。它对会话和迟到回报过于绝对，因此保留同范围原生接续，吸收第一份的反证处理和无变化停止条件，以及第二份对成果引用变化的关注。没有采纳永久任务、每次必开新会话或旧回报一律沉默。评价依据与竞争模型见[架构选择](decisions.md)。这属于设计审阅，不是性能或自治效果评测。
