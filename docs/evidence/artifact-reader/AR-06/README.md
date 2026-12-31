# AR-06 按交付读取作品，不含离线导出

基准 `2b24876`，接口 `b3f9b5a`，重启与分页用例 `cb54a3c`。读取与 B3 专项通过。追加回归的六项失败见[根因与隔离复测](r4.md)。本记录不代表整个 AR-06 通过。没有改前端或导出，没有部署。交互待用户复看。

`artifactFor` 按最终 deliveries 视图和阶段事实筛选，再核对封存的工作、周期、作者和代码版本。改注册、重用原路径、移动工作不会改变原封存的项目 ID，也不会阻止正文读取。旧稿使用原文 SHA-256 和版内行号。原 `/report` 多一个 `hasArtifact`，清单损坏仍为 true，不把交付说明当作品。索引按区块再资源分页，把 `nextOffset` 传回 `?offset=`，可附 `taskId` 和 `digest`。失效 404，损坏 409，散列过期 412，单条目录元数据超预算返回 413，不截断原件。只有已封存 PNG 可内联，其余按原字节下载。

## 验证

使用隔离 Node 26.15.1、临时库、回环 lab 和工作树内 `.scratch/tmp`。默认 Node 22 没有 worker_threads.locks，切换项目环境后重跑。四份只读原件按 `test/artifact-baseline.ts` 固定工作、周期、完整 ID 和散列核对。重启后逐段读取两版 #8 及两份文字稿，重组原文散列一致。大厅按 `test/artifact-hall.ts` 的固定树与散列直接装入隔离对象库，不启动作品或插件。重启后 13 份文件逐件相符，旧 `/image` 也返回指定树原图。没有走作者工具采集。另验 1000 段、500 个资源的完整目录，取消重试、损坏恢复、角色不适用、跨工作、版本错配、退回、旧周期和原报告活动与补丁。

```sh
export TMPDIR="$PWD/.scratch/tmp" # 预建目录，设置 CHROME、ARTIFACT_SAMPLES
npm run check
npm run build
node --test test/artifact-read.integration.ts test/artifact-assets.test.ts test/artifact-legacy.test.ts test/artifact-finalize.integration.ts test/versions.test.ts
env -u ARTIFACT_SAMPLES node --test test/artifact-read.integration.ts
ARTIFACT_MAIN=$PWD/.scratch/ar01 node --test --test-name-pattern='由主干实例' test/artifact-finalize.integration.ts
```

静态、构建通过。设置 `ARTIFACT_MAIN=$PWD/.scratch/ar01` 后联合重跑 25 项全过，含错误 MIME 和错配资源引用。替身 5 通过。旧服务重读报告及新库封存不变，没有切换正式服务。

额外执行 `node --test test/artifact-images.browser.ts test/verification.browser.ts test/development.test.ts`，7 过 6 失败。verification 通过。浏览器旧图解码失败，开发用例 5 项失败，含 APFS 拒绝 node_modules 链接。在同一工作目录运行基准的 development 测试，复现相同 5 项。另用基准和候选的隔离归档重跑，双方均复现旧图解码和 4 项开发失败。没有修改这些用例或绕过文件检查。

## B3

`adfcebe`、`2b24876` 分别用 `git archive <sha> src web test package.json tsconfig.json` 解入 `.scratch/ar01`、`.scratch/base`，各执行 `npm run build`。根目录运行 `node docs/evidence/artifact-reader/AR-06/b3.mjs`。同机 Apple M4 10 核，起始负载 4.24/4.85/3.60，Chromium 145.0.7632.6。三侧按 AR-01、基准、候选交替五轮。每项预热一次，再记 20 次。冷连接逐次关闭，热连接复用，均禁用 HTTP 缓存，不是重启进程或清系统缓存。无包工作，无会话。测浏览器发出 fetch 到完整 JSON 解析，逐次核对内容和服务端状态、字节数。没有测页面渲染。原始 [b3.jsonl](b3.jsonl) 由 `.scratch/b3.json` 按首行元信息、每轮一行拆出，points 为 [浏览器 ms, 响应体字节, 服务端请求至 finish ms]，connections 含预热。全部 200，无漏记、失败或重试。

每轮最近秩 p95，表内为五轮中位数及范围，单位 ms。旧侧无作品接口，不记 0。

|样本|冷|热|响应体最大字节|
|---|---|---|---:|
|AR-01 desk|3.4 (2.4–5.3)|2.3 (2.2–2.4)|13508|
|基准 desk|2.8 (2.4–6.3)|2.6 (1.9–3.0)|13508|
|候选 desk|3.0 (2.4–5.0)|2.8 (2.2–3.7)|13508|
|AR-01 report|0.9 (0.7–2.1)|0.6 (0.6–1.5)|9662|
|基准 report|1.6 (1.1–2.4)|0.8 (0.5–1.5)|9662|
|候选 report|2.1 (1.5–4.4)|1.0 (0.6–2.6)|9682|
|T 索引|5.3 (4.3–9.6)|3.9 (3.4–5.2)|4290|
|N0 第一版索引|1.5 (1.0–1.8)|0.7 (0.6–1.8)|20577|
|千段、超过 1 MiB 封存首包|6.6 (6.3–9.5)|5.7 (5.7–5.9)|130940|
|同稿末段|5.7 (5.5–6.9)|5.7 (5.2–6.2)|1246|

索引均不超过 131072 字节及 200 ms。千段热组浏览器中位数 5.2 ms，服务端 4.334 ms；末段虽只传 1246 字节，服务端仍需读取校验整份清单，中位数 4.081 ms。未拆分 CPU 与 SQLite 耗时。旧操作波动覆盖差值，不宣称加速，增量未达 30 ms。app.js gzip 为 257366 / 257375 / 257375 字节。下一步由接线方验证离线导出和实际客户端，分开复核旧浏览器用例。
