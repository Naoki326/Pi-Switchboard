# AR-22 工作台私聊修复回归

`b194b94` 已有这 9 个失败。`fa6e8a1` 只改 `test/workbench.test.ts` 的回环收件人后，整份文件 25 项通过，未跳过。`npm run check` 通过。本记录不代表 AR-22 全链路验收通过。

## 原因与契约

原全套日志 `all.mgiFmt/test` 第 1150 行起，两个用例等不到工具请求，六个未得到预期项目或开发目录，一个收到新交办卡。测试来自 `c197ac7`。`dece3ae` 取消私聊关键词直接执行和本地进度回复。`b194b94` 与 `fa6e8a1` 都已包含这个决定。两版的 `test/workbench.test.ts`、`src/environment.ts` 和 `src/mail-work.ts` 相同。

按 [协作模型](../../../collaboration.md)、[ADR-0003](../../../adr/0003-task-ownership.md) 和 [ADR-0010](../../../adr/0010-no-permission-management.md)，收件成员按本分支处理已有工作，转交使旧安排失效。`src/mail.ts` 只把核实的修复参数交给成员。原回环收件人没有调用 `task_repair_environment`，遇到交办历史还会再次整理新卡。延长等待不能触发调用。

测试只替换临时实例的收件模型。它通过 `mcp_call` 提交本轮给出的工作、项目、执行、问题和接续标记，无修复参数时按分支编号调用 `task_get`。回信原样返回工具结果。服务实际校验、写入、恢复与执行，原负责人仍使用既有 lab。检查拒绝和转交后状态不变、并发与重启不重复启动、混合问题和暂缓指令、原话题和完整标题定位，以及真实隔离副本内读写、运行测试、交付和原目录不变。未修改产品、共用提供者或其他测试。

## 复验

macOS arm64，Node v26.15.1。临时目录若直接嵌在被 Git 忽略的 `.scratch` 下，样例文件会被项目筛选排除，交办卡和答复继续另报空版本。用独立空 Git 根隔开夹具，未改筛选规则或放宽版本断言。

```sh
export TMPDIR="$PWD/.scratch/fixture-tmp"
git init -q "$TMPDIR"
npm run check
node --test test/workbench.test.ts
```

历史对照使用 `git archive` 将对应提交的 `src`、`web`、`package.json`、`test/{fixture,provider,knowledge-report,documentation-lab,workbench-fixture,workbench.test}.ts` 导出到工作树下的临时目录，同一 `TMPDIR` 运行同一测试命令。

| 版本 | 通过 | 失败 | 跳过 |
| --- | ---: | ---: | ---: |
| `b194b94` | 16 | 9 | 0 |
| `fa6e8a1` | 16 | 9 | 0 |
| `fa6e8a1` 加本次测试改动 | 25 | 0 | 0 |

逐项比对原全套日志，两个未改版本的失败名称和行号完全一致。原行号为 119、164、217、246、321、366、377、422、488。修复后额外核对完整修复参数及 `task_get` 回执的工作编号，不以回信文字代替持久化结果。

后续由整合分支重跑 `npm test`。本次仅处理该文件，未测浏览器、真机或 B0 至 B7，无性能数据。交互待用户复看。
