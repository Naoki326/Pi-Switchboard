# R8 交付备份与恢复

`8ed3b1c` 上的 [恢复集成测试](../../../../test/artifact-retention.integration.ts) 已跑通。项目和会话移除后，服务重启仍能并发读取新旧交付。旧程序在备份副本上读回三份执行说明、正式意见和两次验收。再启动新程序后，两份作品的清单、正文和每份原件均与输入一致。此结论只覆盖 R8 的恢复路径。

[既有 AR-05 测试](../../../../test/artifact-finalize.integration.ts) 在同一目录回读说明，草稿不带附件。本次不重复事务故障注入。

## 复跑

在仓库根目录使用 Node 26.15.1、Git、tar 和已安装的依赖。Git 历史须包含 `b194b947ab436342bffa69c32e3d27b26431d733` 和 `aa3caf94bc5b01df546c2b2039785b0e140feb26`。缺提交时测试会失败，不跳过。默认 Node 22.22.2 在启动旧程序时缺少 `node:worker_threads` 的 `locks` 导出。切换到项目测试环境后重跑。

```sh
npm run check
node --test test/artifact-retention.integration.ts
export TMPDIR="$(mktemp -d "$PWD/.scratch/retention-suite-XXXXXX")"
node --test test/artifact-read.integration.ts test/artifact-retention.integration.ts
```

静态检查通过。最终联合运行 9 项通过，0 失败，0 跳过。此次 `artifact-read` 另用 `ARTIFACT_SAMPLES` 核对四份只读原件。未设置时该组使用替身。恢复用例不依赖这些私有材料。它使用模拟文字和 [S 的固定清单与散列](../../../../test/artifact-hall.ts)，不执行作品代码。所有数据库、会话和项目均在工作树 `.scratch/` 下，模型请求只到本地 lab。

## 恢复检查点

1. `git archive` 解出旧程序和它的测试入口。`b194b94` 从空目录启动，创建项目工作、交回旧代码并验收。新程序直接打开该库，首周期验收逐字段一致。未手工改表或预填封存记录。
2. 重新打开工作。回环 lab 指示 Pi 调用 `prepare_artifact` 交初稿，收到针对初稿正文块的正式意见后，再调用 `prepare_artifact` 和 `deliver_feedback` 交修订，验收修订版。两版的正文不同，13 份资源按相反顺序编号，包含十图、说明、源码和测试。并发请求两版相同 ID 的区块和资源，核对指定交付、清单 SHA-256、区块内容及逐件字节。
3. 停服务和 lab，移除注册项目目录与会话。新服务重启后重复读取。旧交付仍按 `legacy` 读出原文，两个新快照仍各自匹配。旧报告的变更记录和三份说明的散列不变。
4. 停服后只复制 `board.sqlite`、存在时的 WAL、`development/` 和 `artifacts/`，改名隔离源目录。旧程序仅在副本启动。用 `/tasks` 和 `/report` 核对三份说明、意见原话、来源、选段、回应和两周期验收。旧程序不负责解释新清单。这里只发读请求，不假设旧程序启动时不会写库。
5. 再升级副本前暂扣一个对象。初稿对应请求返回 409，修订版同 ID 返回 200 且散列正确。说明、意见和验收仍可读。放回该对象后，无需重启，两版全部原件再次相符。另从副本的 Git 历史按旧交付树读出变更文件核对字节，不以数据库补丁代替原件。

## 交接给 AR-22

此项验证停服复制，不证明在线备份、插件换版、浏览器多窗或真机交互。交互待用户复看。未重测 B2、B3，既有原始数据见 [AR-05](README.md) 和 [AR-06](../AR-06/README.md)，不作为本基准性能结论。AR-22 合流后需重跑此用例及计划中的旅程和性能矩阵，不能据此勾选整个 R8。
