# AR-02 契约核验

`artifact/02` 基准 `744b888`，代码与测试 `017817504417a1b9c9b6c89807312ed395f4b04d`。静态检查、构建、21 项测试和 B1 通过。严格入口拒绝坏字段，宽容入口逐项保留有效摘要和投影，报告原始路径。重新加载环境后 Node 为 v26.15.1。只读样本中 #5 和 #8 两稿均属周期 0，固定大厅提交含 `web/hall-motion.ts`。主干用 `web/artifact.ts` 的 `readArtifact` 解析，`web/history.tsx` 的 `Download` 用原文创建 UTF-8 Blob 和对象 URL。主干没有 v1 解码，不能把缺项记成零耗时。

已实测四份原件。测试按工作、周期、完整 ID 与原文 SHA-256 核实输入，每十行一段，末段保留原换行。编码解码后移除投影，重新解析，逐段核对来源标识、原件摘要、行号和原字，再读回 Blob。输出与原件字节完全一致。#8 两份各为单行 JSON，按修订原样导出，不补底稿。未执行作品代码。

|输入|SHA-256 前 12 位|字节|行|段|
|---|---|---:|---:|---:|
|#5|85f39c438fbf|9446|160|16|
|#8 第一稿|9d2a81e7bc9f|4811|1|1|
|#8 第二稿|a899c2740c10|4688|1|1|
|大厅 `aa3caf94bc5b`|0ca2093609c6|8098|183|19|

Node 与 Chromium 在黄金样本上返回相同的正文和定位。超限清单抛出 `limit`，没有可交给渲染器的结果。

## B1 实测

固定大稿解码和校验各轮 p95 中位数不超过 80 ms。相同原文读取及导出若同时慢超过 15% 且增加超过 30 ms 则失败。两项均未触线。

[原始样本与各轮 p95](B1.json) 的单位为毫秒。Apple M4，10 核，macOS arm64，启动时负载 2.10、1.92、1.80。每种状态 5 轮，每轮每侧 20 次，奇数轮逐对 AB，偶数轮逐对 BA。冷态每对新建 Node 进程，热态预跑一对后复用进程。只区分解析器冷热，不清系统文件缓存。每轮取排序第 19 个样本。独立复算 400 次操作，零失败、零重试，无剔除。

|路径|冷 p95 中位数|冷范围|热 p95 中位数|热范围|
|---|---:|---:|---:|---:|
|A 主干解析及导出|59.641|55.679 至 61.176|48.034|43.056 至 49.960|
|B v1 解码及校验|7.114|6.425 至 9.062|6.447|5.952 至 6.719|
|B v1 含导出|7.751|7.170 至 9.926|6.792|6.326 至 7.091|

单调时钟从读取内存中的 UTF-8 字节开始。A 调用未改动的主干 `readArtifact`，B 对 1,240,066 字节的清单调用 `JSON.parse` 和 `parseArtifact`，含 2,000 个导图节点。两侧原文同为 1 MiB、1,000 段。B 从块拼回原文。两侧执行与 `Download` 相同的 Blob 和对象 URL 操作，计至读出全部字节、撤销 URL。计时后逐次核对导出字节、标题和起始行。进程启动、生成输入、浏览器点击和写磁盘不计入。两侧解析任务不同，不据此推断页面提速。

单独运行 30 次候选 CPU 采样，`checkSize` 的 JSON 序列化和 UTF-8 计量为最热契约函数，49 个直接采样点。采样不进入上表。

## 复验与回退

使用 Node 26，`ARTIFACT_SAMPLES` 指向只读核对数组，`CHROME` 指向 Chromium 145.0.7632.6。未设置环境变量时默认单测不代表现场验证。

```sh
npm run check
npm run build
ARTIFACT_BROWSER=1 node --test --test-timeout=30000 test/artifact-contract.test.ts test/artifact.test.ts
git diff --exit-code 744b888 -- web/artifact.ts web/history.tsx
ARTIFACT_B1=docs/evidence/artifact-reader/AR-02/B1.json node --test --test-timeout=100000 test/artifact-contract.test.ts
node --cpu-prof --cpu-prof-interval=100 --cpu-prof-dir=.scratch --cpu-prof-name=final.cpuprofile test/artifact-contract-b1.ts profile
```

B1 命令含真实原件复验共 8 项。文档 JSON 示例也已由严格入口成功解析。另将 `git archive 744b888 -- package.json web src` 解包到本工作树 `.scratch/rollback`，用同一只读依赖重建，`cmp` 确认基准与候选 `dist/app.js` 逐字节一致。SHA-256 为 `408e6525ce7c0c84cf6b498c0b803b44401111a47671a698c1cd482e6e78846b`，gzip 均为 256,963 字节。无数据库或部署变更。

AR-02 不改交互，不涉及用户复看。没有测 B4 页面渲染或资源封存。AR-01 合入后将本用例接入统一探针。AR-04 仍需核对资源实际字节，AR-06 仍需验证完整下载链路。
