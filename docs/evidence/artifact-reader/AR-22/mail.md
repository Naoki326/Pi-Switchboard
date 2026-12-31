# AR-22 私聊工作卡回归

`test/mail-control.test.ts` 原六例全部通过，进程自然退出。另在第四例重启前注入失败，进程保留失败并自行退出。只改该文件内的测试和夹具，未改产品、共享 `provider.ts` 或其他测试。

基准 `fa6e8a1`，候选为本文同一提交，测试文件 Git blob `2d1b230cf6c44c5085f183c5b56de0b067d44478`。Node 26.15.1，临时服务、SQLite 和 lab 回环，未调用真实模型。

## 复现与原因

基准执行 `node --test --test-reporter=tap test/mail-control.test.ts`。六例均输出 `not ok`。第一例得到 `undefined` 而非候选编号，第二至五例报 `请从原话题选定工作`，第六例报 `旧版本地查询已停用，请刷新后重新发送。`。六例报错后仍有一个测试服务子进程存活，外层在 35 秒到期时结束该进程组。与 [AR-14 的记录](../AR-14/inbox.md) 一致。

第四例只在重启前手动关闭数据库和服务，取卡失败就跳过清理。现在启动后立即登记 `t.after`，正常重启仍先关闭原实例。其余各例也在准备数据前登记清理。

## 按现行契约核对

- `dece3ae` 取消私聊关键词拦截。沿用 [协作模型](../../../collaboration.md) 和 ADR-0002，保留原问题，在同一分支让 lab 按名称调用 `task_search`、按编号调用 `task_get`。等原信回信成功才读卡。续问不补写新的 `#编号`，避免掩盖分支选择错误。
- lab 每次回信只调用一个查询工具。混合编号和名称在同一分支分别查证。单信多工作用同一关键词查到两项，逐项归档，核对回执顺序和后续查询。保留同名消歧、无匹配、全角编号、外部工单和答复正文不换目标。工作 2 实际产生问题 1，核对 `questions` 的 `id`、`runId`，从卡片黑板核对问题原文，答复只落在工作 2。
- `46b889e` 引入会话增量。回环请求的 `messages` 包含原委派，最新 `input` 是本轮答复。两者分别检查，并核实 `sessionFrom` 和 `assignment`。私聊收件人收到备注，启动、接续的实际请求及黑板均不得出现备注。
- 保留跨卡冲突、同卡并发重放、事务回滚、转交和旧卡失效、实际委派、复核与停止、补充、错版与跨工作退回、重启重试、按周期验收及归档恢复。沿用 ADR-0003、ADR-0004。比较操作前后的回环调用，检查失败不引发额外执行。新 `localOnly` 请求和过期预设分别拒绝。模拟升级前已排队的本地查询，唤醒必须失败，保留原编号，无会话、无模型请求。

## 验证

| 命令 | 结果 |
| --- | --- |
| `npm run check` | 退出 0 |
| `node --test test/mail-control.test.ts` | `ℹ pass 6`，`ℹ fail 0`，跳过 0，退出 0 |
| `node --test --test-concurrency=3 test/{mail-control,mail-work,current-work,progress,artifact-accept,continuity}.test.ts` | 29 通过，失败、跳过、取消均为 0，退出 0 |
| `git diff --check` | 退出 0 |

失败清理探针使用 `node --import <data-url> --test --test-name-pattern=实版退回 test/mail-control.test.ts`。仅在该次进程用下列模块替换断言，原拒绝检查通过后故意抛错。输出 `Error: before-restart-probe`、`ℹ fail 1`，自然退出 1，未触发 20 秒上限。正常回归不加载探针，所有命令均未使用 `--test-force-exit`。

```js
import assert from 'node:assert/strict'
const rejects = assert.rejects
assert.rejects = async (...args) => {
  await rejects(...args)
  throw Error('before-restart-probe')
}
```

这里只验证旧测试阻塞项。未运行完整 `npm test`、浏览器或 B0 至 B7，未部署。AR-22 汇总时仍需在集成候选执行全套回归，交互待用户复看。
