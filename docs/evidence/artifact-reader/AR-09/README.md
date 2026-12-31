# AR-09 作品摘要

主窗和对照窗各自切换正文与摘要。点击卡片只定位本窗。实现 `a320666`，前置 `788a37d`。隔离验证，未合入、未部署。交互待用户复看，整项不勾完成。

## 复验

用 Node 26、CHROME 和 ARTIFACT_SAMPLES。后者指向 AR-01 已核对的四份记录，完整身份、周期和摘要值见 `test/artifact-baseline.ts`。先在前置构建并复制 `dist` 到 `.scratch/base`，再切候选执行：

```sh
npm run check
node --test test/artifact-summary.test.ts test/artifact.test.ts test/artifact-legacy.test.ts test/artifact-contract.test.ts
npm run build
node --test --test-name-pattern='独立成果阅读、回位、对照和反馈' test/artifact.browser.ts
node --test test/artifact-summary.browser.ts
node test/artifact-summary-b5.ts
```

静态检查及 30 项相关测试通过。首次误用 Node 22 时缺少 worker_threads.locks，改用项目环境重跑。既有阅读、回位、对照和反馈三宽度用例均通过。未运行 B4。

## 现场

临时服务和 SQLite，Chromium 145。1440×960、390×844、320×568、1360×844 均读到 #5 的 L28，校验标题、行号、命中点、原提要回查、Esc 回焦和横溢。窄屏使用触控模拟并旋转。两份 #8 原件各存入独立演练快照。直接写坏清单会被服务端拒绝，因此用真实旧版 hints 替换新版响应中的摘要，正文仍取真实服务。主窗只见本版节选，对照窗可读作者概括，两窗分别定位，原文散列相符。无需项目包。模拟提供者请求为 0。

本地 `.scratch/summary/{宽度}-{article,located,compare}.png`，不入库。对照原型 `core/app.jsx` 的 Brief 和 `core/style.css`，保留标题、右上箭头、竖排卡片与窄屏内距，颜色沿用工作台主题，逐条标来源。未改原生导图。

## B5

[逐轮结果](B5.md) · [原始记录](b5.jsonl)。#5 同一服务，交替加载前置和候选的 app.js 与 app.css。以旧目录同段跳转为对照。前置无作品摘要。冷组每次重开阅览器，热组复用该窗，不清操作系统缓存。每轮 20 次，取第 19 个有序值。测命中后 DOM 激活至下一帧可见且命中原句或 L28，检查滚动位置。手机目录触发 select change。实际点击和触控另测。机器 10 核，起始负载 19.59，另有 Node 和 Chromium 作业，不据此宣称加速。脚本 gzip 261833 → 263394 字节，相比 AR-01 的 257366 字节增 2.34%。

不足与下一步：限时保留所有已落盘轮次，未满五轮不判通过。补齐边界宽度、压力件、软键盘和用户双端复看。前置包可重新载入并完成原目录定位，未对共享分支或服务执行回退。
