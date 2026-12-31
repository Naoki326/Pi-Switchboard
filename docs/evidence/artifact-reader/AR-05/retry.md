# AR-05 / AR-07 重试保稿与快照缺失

已修复两项 P1。基准 `788a37d`，候选为 `artifact/retention` 本提交。只补说明的重试保留原稿。新交付丢失快照整行后仍能查看说明，作品接口明确报错，不把说明解释成旧稿。没有修改正式意见逻辑、原表或历史交付。

## 故障复现与验证

在临时服务用 lab 驱动真实 Pi 工具。把新增测试和模拟提供者放到基准代码上，两项 `hasArtifact` 断言均为 `false !== true`。修复后验证如下。

- `prepare_artifact` 回执含原稿散列。插入快照后、提交前令服务以 81 退出，重启见原尝试中断且未交付。取消工作时重试遭拒，重开后相同请求只创建一次新执行。新执行仅补说明，不再调用暂存工具。再次重启按新编号读回原散列和正文，仅一份交付。
- 重试事务只复制直接 `retryOf` 上同工作、周期、项目路径、责任记录和执行者的中断或失败草稿，分配新的暂存编号。收尾仍重验内容和材料。错误重交撤销原稿，下一次只写说明仍失败，交付数为零。
- 新封存事务同时插入 `artifact_deliveries`，外键指向执行。删除临时库的无附件快照整行后重启，`/report` 原说明不变且 `hasArtifact=true`。目录、区块、线索、导出和资源均返回 409，不可读。
- 用 `788a37d` 启动临时库并通过工具生成无标记快照和普通报告。候选、基准、候选依次重开，逐次核对原执行编号、状态、输出和快照内容，标记始终为零。另核对四份冻结历史原件。回退程序仍能读说明。旧库中本来就没有标记且快照也已消失时，无法仅凭报告判断是否曾有作品，不自动补写。

## 命令与结果

Node 26.15.1。用 `git archive 788a37d` 在工作树 `.scratch/base` 展开基准并链接同一只读依赖。按隔离环境设置 `ARTIFACT_SAMPLES`，真实材料仅在工作树 `.scratch` 的临时库读取。

```sh
npm run check
ARTIFACT_MAIN="$PWD/.scratch/base" node --test --test-concurrency=2 test/artifact-{read,retry,finalize,author}.integration.ts
node --test --test-concurrency=2 test/{cancel,recovery,feedback,feedback-recovery}.test.ts
node test/artifact-service-perf.ts "$PWD/.scratch/base" --draft
node test/artifact-author-b2.ts "$PWD/.scratch/base"
node test/artifact-service-perf.ts "$PWD/.scratch/base"
```

类型检查通过。作品专项 16 项、取消与恢复及意见回归 38 项全部通过，零跳过。初测将 `TMPDIR` 指向 `.scratch/tmp`，私有过程恢复断言在基准和候选均失败。系统默认 Node 缺少 `worker_threads.locks`。回归组用指定 Node 和默认临时目录重跑，无真实材料。

## B2 邻近操作

[原始记录](retry-b2.jsonl) 保留事务等待、持锁和合计用时，以及暂存回执和普通文本请求数，去掉无关 HTTP 采样。基准与候选交替五轮，每轮每侧二十次，按第 19 个值取 p95。10 核，开始一分钟负载 8.36，期间有并行测试。只核对预算，不宣称提速。

- 候选带稿持锁各轮 p95 为 0.793、1.543、0.886、1.282、0.802 ms 和 0.733、0.721、0.779、0.767、0.950 ms。中位数 0.886 和 0.767 ms，低于 80 ms。等锁中位数 0.015 和 0.012 ms。带稿探针对照侧为普通交付。
- 普通收尾合计 p95 中位数，新连接组基准 0.376 ms，候选 0.428 ms；复用组基准 0.557 ms，候选 0.401 ms。连接分组只针对伴随 HTTP 请求，每轮重启服务，没有清系统缓存。
- 候选小稿首次正确暂存和再次暂存各轮 p95 均为 2 ms，按毫秒活动记录计，低于 200 ms。双方普通文本每次仅一次 lab 请求。探针未单独计时故障重启和重试调度。未改页面，未做双端复看或部署。
