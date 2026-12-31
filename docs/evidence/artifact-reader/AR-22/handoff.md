# AR-22 私聊交办和工作查询回归

`b194b94` 与 `fa6e8a1` 在相同的两份测试中均为 8 通过、5 失败、0 跳过。两份测试在这两个提交间无差异。交办的四例仍从普通追问中找本地状态文案。内置 MCP 的一例仍从归档指令读取本地 `work.action`。这些失败早于成果阅览改动。

`dece3ae` 取消了私聊关键词拦截。按 [协作模型](../../../collaboration.md#实现对照) 和 [ADR-0002](../../../adr/0002-task-blackboard.md)，独立对话沿原分支处理，不公开整段私聊。`4ca201e`、`5757410`、`d248f14` 分别让查询返回现行要求、推进事实和指定交付。交办确认回执仍由本地生成，普通追问不再如此。

## 复现和核对

Node v26.15.1，临时 SQLite、回环 lab 提供者。`git archive b194b94 src test package.json tsconfig.json web scripts` 解到本工作树 `.scratch/` 下的独立目录。另取一份相同副本，只覆盖下列两份测试。两份副本均沿用本工作树的只读依赖。

四组均执行 `node --test --test-timeout=35000 test/handoff.test.ts test/control-mcp.test.ts`。

| 产品代码 | 测试 | 通过 | 失败 | 跳过 |
| --- | --- | ---: | ---: | ---: |
| `b194b94` | 原版 | 8 | 5 | 0 |
| `fa6e8a1` | 原版 | 8 | 5 | 0 |
| `b194b94` | 本提交 | 13 | 0 | 0 |
| `fa6e8a1` | 本提交 | 13 | 0 | 0 |

- 保留原追问，再沿该分支让 lab 调用 `task_get`。工具参数不写 `#`，不能自行选中新工作。按回信的 `work.ids`、实际提问和接续执行编号，核对待答复、重启后已交付待复核且未验收，以及失败待跟进且无交付。换编号只影响对应分支。
- 只在工具结果中排除私聊原话和内部错误，不把同分支成员可见的历史问答当成泄露。工单、项目和成员编号不能选中无关工作。对同号的另一项工作，`read_work_brief` 和 `task_get` 均拒读，后者也不返回工作卡。
- `localOnly` 被拒且不调用模型。`task_get` 生成卡片，打开卡片不调用模型、不归档。原归档指令在默认话题实际写入，核对回执和工作状态后从卡片恢复。逐次确认话题仍检查调用参数、放行前后状态、停止及停用。

`npm run check`、`git diff --check` 通过。`node --test --test-timeout=35000 --test-concurrency=2 test/current-work.test.ts test/progress.test.ts test/mail-work.test.ts test/artifact-accept.test.ts` 通过 15 项，无失败或跳过。

## 交接范围

仅修正两份测试，未改产品或 `test/provider.ts`。项目副本执行成功，未触发 Linux 嵌套隔离失败分支。回退两份测试会恢复上表原版结果，不涉及数据迁移。本次未跑全量 `npm test`、浏览器、真机或 B0 至 B7，没有性能数据。AR-22 整体验收和交互复看仍待汇总。
