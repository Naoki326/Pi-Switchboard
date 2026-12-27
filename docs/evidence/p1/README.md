# P1 验收记录

本页对应旧版本 `78b94ad`。当前版本的复跑命令、场景与截图见 [产品化验收](../workbench/README.md)。

[规格 #1](https://github.com/Naoki326/Pi-Switchboard/issues/1) · [本地规格](../../p1.md) · [架构取舍](../../architecture.md) · [决策记录](../../decisions.tsv)

场景是「比较两种导出方案」。实测使用 Windows、Node.js 25.9.0、Pi SDK 1.11.0 和 Chrome。后端通过 Pi 的 `fauxProvider` 返回脚本化内容，不连接模型服务。测试不需要 GitHub、pi-web 或真实会话。

## 复跑

在仓库根目录用 Git Bash 执行。浏览器测试默认使用本机 Chrome。若安装位置不同，用 `CHROME` 指定可执行文件。

```bash
unset NODE_OPTIONS
export npm_config_script_shell='C:/Program Files/Git/bin/bash.exe'
npm ci --ignore-scripts
npm run check
npm run build
npm test
npm run e2e
```

`npm test` 和 `npm run e2e` 各自启动隔离后端，使用随机回环端口。控制台会打印临时数据目录。每个目录保留 `board.sqlite` 与私有 `sessions/`，便于复核。第二实例测试预期会打印「该工作区已由另一个 Switchboard 服务管理」。浏览器截图写入 `.scratch/screens/`，不会覆盖本文附图。

## 验收结果

| 工单 | 实际观察 | 可复核测试 |
| --- | --- | --- |
| [#2](https://github.com/Naoki326/Pi-Switchboard/issues/2) 建档 | 本机用户是创建者和负责人。创建没有提供方请求。归档、刷新、重启后任务仍在，未验收。 | [任务测试](../../../test/tasks.test.ts) |
| [#3](https://github.com/Naoki326/Pi-Switchboard/issues/3) 委派 | 同一请求并发到达并在重启后重发，仍只有一次提供方调用。最终文本与会话记录一致，证据含两种实际序列化样本。 | [派发测试](../../../test/runs.test.ts) |
| [#4](https://github.com/Naoki326/Pi-Switchboard/issues/4) 中止 | 同一任务并行执行时，停止目标后其 SDK 记录为 `aborted`。迟到的停止不影响另一条执行。第二个服务未取得工作区。原进程退出后，重启保留进展并标为中断，没有再调用模型。 | [中止与重启测试](../../../test/stop.test.ts) |
| [#5](https://github.com/Naoki326/Pi-Switchboard/issues/5) 验收 | 补充请求实际携带原目标、前次成功结果和补充要求。人工验收前 `acceptedAt` 为空。验收、归档和重启后两次结果都可查看。 | [验收测试](../../../test/accept.test.ts) |

[浏览器测试](../../../test/browser.ts) 另走完整流程。先停止第 1 次执行，再调查、补充、切换历史、验收、归档和刷新。脚本同时读取 SQLite 的提供方请求和 SDK 文件里的结束原因。

1. [第 1 次执行中](running.png)。刷新后仍有真实增量，可以中止本次执行。
2. [第 2 次执行成功](report.png)。对照 CSV 和 JSON 样本。第 1 次已停止，任务仍待验收。
3. [第 3 次补充调查后验收归档](accepted.png)。三次执行都能回看。

另一次浏览器验收中，逐条用数据库中的文件路径打开 JSONL。三份文件的会话头 ID 和助手文本都与对应 Run 一致。按派发顺序，SDK 结束原因分别为 `aborted`、`stop`、`stop`。仅最后的人工验收操作写入验收时间。

这些结果验证平台行为，不验证真实模型质量、任意项目的导出性能、跨进程热接管或外部工具操作的原子性。
