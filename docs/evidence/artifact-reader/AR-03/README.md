# AR-03 旧报告只读解释

实现、隔离库回查、双端一致性和 B1 已验证。额外的 B4 冒烟未通过稳定性检查，未完成全量 B4。不勾整项通过。

基准 `edd8cd1` 含 AR-01、AR-02。实现 `08a1107`，最终产品 `7f69178`。`web/` 与基准无差异。两次构建的 `dist/app.js` 逐字节一致，SHA-256 为 `408e6525ce7c0c84cf6b498c0b803b44401111a47671a698c1cd482e6e78846b`，与 AR-01 相同。gzip 为 257366 字节。浏览器入口不引入转换器或散列库。

## 原件与定位

样本按 `test/artifact-baseline.ts` 的四组完整 ID、工作、周期和散列核对。在临时 SQLite 导入后先验收 #5，再通过 `/report` 取回。#5、#6 分别得到 13、9 段，按独立行号清单回查每段起止行和原文字节。#8 两版分别得到 70、65 段，含原件。对照独立 `JSON.parse` 递归核对字段、顺序、数组下标、数量及标量，未补缺项。`runs`、`acceptances`、`acceptance_checks` 前后全表散列与 `PRAGMA data_version` 不变，读取期间历史更新 0。未写生产库。

Chromium 从临时服务读取四份原文，用 Web Crypto 计算摘要，转换结果经契约解析后与 Node 结果一致。未传摘要时只有版内 ID 记录原行，不写 `source`。深于 32 层的 JSON 回到完整原件。原生树多值引用在原件保留，不硬塞进单值 `ref`。此步骤不判定交付资格，不接入新阅览入口。

## 复验

Node 26.15.1，macOS arm64，Apple M4，10 核。设置只读 `ARTIFACT_SAMPLES` 和 `CHROME`，`TMPDIR` 指向本工作树 `.scratch`。在 `.scratch/base` 解出 `git archive edd8cd1`，链接同一只读依赖，在基准和候选分别执行 `npm run build`。以下命令在候选运行。

```sh
cmp .scratch/base/dist/app.js dist/app.js
git diff --exit-code edd8cd1 -- web
npm run check
ARTIFACT_BROWSER=1 node --test test/artifact-legacy.test.ts test/artifact.test.ts test/artifact-contract.test.ts test/artifact-baseline.test.ts
ARTIFACT_LEGACY_B1=docs/evidence/artifact-reader/AR-03/b1.json node test/artifact-contract-b1.ts
ARTIFACT_LEGACY_B1=.scratch/profile.json node --cpu-prof --cpu-prof-dir=.scratch --cpu-prof-name=legacy.cpuprofile test/artifact-contract-b1.ts profile
node test/artifact-perf.ts --case B4 --dataset T --smoke yes
```

类型检查通过。30 项测试通过，无失败或跳过。

## B1

[原始数据](b1.json)含样本散列、机器负载及每次耗时。复用 AR-02 的 1 MiB 千段 Markdown。基准为未改动的 `readArtifact`，候选含 `node:crypto` 摘要与 `legacyArtifact`。单调计时从 UTF-8 读取至结构可用，再到 Blob 导出回读。每次核对千段标题、行号和导出字节。冷热各 5 轮，每轮每侧 20 次，逐轮交换先后。冷态每侧每次独立进程，不含启动。热态预热一次后复用进程。失败和重试均为 0。

各轮 p95 中位数和范围，单位 ms。

| 模式 | 基准含导出 | 候选转换 | 候选含导出 |
| --- | --- | --- | --- |
| 冷 | 89.48 [77.29, 123.01] | 92.18 [73.22, 126.44] | 93.22 [74.06, 130.82] |
| 热 | 48.18 [47.42, 91.12] | 52.64 [45.84, 101.64] | 53.10 [46.28, 102.22] |

均在 150 ms 内，未触发相对门槛。起始一分钟负载 8.88，另有 Chromium、Node 与系统媒体分析进程。单独采样主要耗时在 micromark 解析。轮间波动大于中位数差异，不推断提速或减速。

## 未完成项

[B4 脱敏冒烟记录](b4-smoke.jsonl)是同构建两套临时服务，各宽度冷热各侧仅 1 轮 2 次。1440、390、320、1360 均读到正确正文，失败计数 0。1360 冷态 120.8 和 273.1 ms，热态 169.4 和 267.9 ms，触发相对门槛，命令退出 1。不能据此判定版本差异。下一步在稳定负载下按基准和候选完整跑 B4。未新增交互，后续阅览交互待用户复看。未部署，未演练服务回退。移除独立转换器不需回填或恢复旧库。
