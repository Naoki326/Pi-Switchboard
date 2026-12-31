# AR-01 当前主干

目标是分清原件、实际可用行为和待实现能力。主干为 `744b88834634fda5a6366344811c3bbe2d8f1f84`，不是设计时的 3abb9b6。两者之间增加了工作取消和恢复。不写主干、生产库或项目目录。此分支只增测试与记录，回退时不涉及数据格式。见[现场路径和缺口](browser.md)。

## 输入

使用与服务一致的 Node 26.15.1。设置 CHROME 为本机 Chromium 可执行文件。在受保护的本地目录生成新文件，不要将原件或截图放进 Git。

```sh
node test/artifact-baseline.ts --extract "$READ_ONLY_DB" "$PRIVATE_DIR/frozen.json"
export ARTIFACT_SAMPLES="$PRIVATE_DIR/frozen.json"
npm run check
npm run build
node --test test/artifact-baseline.test.ts test/artifact-baseline.browser.ts
node test/artifact-perf.ts --case B0 --ref 744b888 --dataset T
node test/artifact-results.ts .scratch/B0/<时间>.jsonl
node test/artifact-service-perf.ts
```

独立提取与原型四份原件逐字核对一致。重跑提取与先前的冻结文件经 cmp 确认相同。没有 ARTIFACT_SAMPLES 时仅用替身。工作 5 为长文，6 为短稿，8 的两个完整执行号不可互换。固定 Git 样本在 test/artifact-hall.ts 单列散列。错版、跨工作、原目录冒充临时库及漏图均拒绝。旧版不提供作品接口、项目插件和片段级协作。无对应性能数据。

## 计时边界

B0 从列表激活工作，经 /report 和「阅读全文」，直到原文首段连续两帧命中。返回计时包括关闭阅览器、点击返回和列表重新出现。每次核实请求成功，失败停止。性能脚本触发已核实命中点的 DOM click，真实鼠标和触控另由浏览验收核对。冷组禁浏览器缓存并重载工作列表，热组同页返回。不是操作系统清缓存。每个视口交替运行两台隔离服务，各五轮，每轮二十次。相同产品树和构建，首包 app.js gzip 257366 字节。记录分段耗时，不以 A/A 声称产品加速。

[服务原始数据](service.jsonl) 是另一个主干 A/A。每轮新建 lab，每侧五轮，每轮二十次。用 Node SQLite 预加载钩子测到实际成功执行的 BEGIN IMMEDIATE、获取写锁及 COMMIT，逐次对执行编号。另从临时服务读列表和工作 5 的完整报告，含 HTTP 请求与解码，分别关闭连接和复用连接。不把连接温度等同于数据库缓存。事务 p95 中位数两组两侧均在 0.35 至 0.37 ms 之间，主要在锁内，获取锁的各轮 p95 均不足 0.02 ms。未测锁竞争。报告请求 p95 中位数冷连接 0.597、0.581 ms，复用 0.453、0.451 ms。各组范围重叠。无错误。B2、B3 正式新增路径须另测。
