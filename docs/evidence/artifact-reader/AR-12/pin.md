# AR-12 主读选段与追问草稿复核

已在 `8488c46` 复现并修复三项前端问题。相同 1440 宽 Chromium 回归用例，基准 5 项失败，候选 5 项通过。交互仍待用户复看，不能据此勾选整项。回归提交 `c24aef8`、`b3ce94d`，修复 `c411a60`。未改反馈、追问或验收后端。

## 复现与判据

依据实施计划的核心阅读与协作、AR-11、AR-12、AR-13 和 ADR-0005。`artifactFor` 排除 `isStage`，而旧的无锚点追问和普通意见无需解析作品片段。保留后者，不改变补齐剩余项沿用原意见的规则。

| 场景 | 基准实际结果 | 修复后验证 |
| --- | --- | --- |
| 历史 #8 第一版主窗选末段，第二版参照再选段 | 主窗按钮仍按下，首信没有 `anchor` | 核对首信、两条分支、lab 收件原文与回到原处；工作除咨询外不变 |
| 同版主窗选末段，副窗摘要定位首段 | 主窗选段被覆盖 | 主窗定位首段，末段仍按下，追问及返回仍为末段。互换主副窗后各自的选择跟窗走 |
| 先选首段，发起末段搜索，打开追问后才放行末段请求 | 实际邮件保存末段 | Playwright 只延迟真实区块响应。等页面定位末段再发信，校验首段的区块 ID、块 ID 和模拟收件内容 |
| 有文档缺口的阶段交付，搜索后追问或提意见 | 首轮 Markdown 复现两个请求都带锚点。JSON 复现仍有选段按钮 | 搜索定位保留，不显示选段按钮和已选提示。两种提交均成功，检查请求和持久化记录均无锚点 |

测试环境为 macOS、Node 26.15.1、Chrome for Testing 145.0.7632.6，临时服务、SQLite、lab。#8 两版完整 ID 和输出来自只读样本，摘要值与[原记录](README.md)一致。截图只留工作树 `.scratch/selected-*.png`、`.scratch/returned-*.png` 及 `.scratch/panes/`，没有提交原文或截图。未运行作品代码或真实模型。

## 复跑

先设置 `CHROME` 和 `ARTIFACT_SAMPLES`。不设后者只能运行脱敏替身。基准在前端修改前构建，复制其 `dist` 给同提交的本地归档。以下为等价重放命令。

```sh
mkdir -p .scratch/base/.scratch
git archive 8488c46 | tar -x -C .scratch/base
(cd .scratch/base && npm run build)
cp test/inquiry.browser.ts .scratch/base/test/pin-repro.browser.ts
pattern='(历史双稿|追问打开后|阶段交付搜索|封存新稿).*1440'
(cd .scratch/base && node --test --test-name-pattern="$pattern" test/pin-repro.browser.ts)
npm run check
node --test test/inquiry-thread.test.ts test/inquiry.test.ts test/view-lifecycle.test.ts
npm run build
node --test --test-name-pattern="$pattern" test/inquiry.browser.ts
node --test test/inquiry.browser.ts test/artifact-panes.browser.ts test/feedback-items.browser.ts
node test/inquiry-perf.ts
INQUIRY_WIDTH=390 node test/inquiry-perf.ts
INQUIRY_WIDTH=320 node test/inquiry-perf.ts
```

`npm run check`、`npm run build` 成功。单元 8/8。三个浏览器测试文件合计 32/32，含会话状态和子测试。各新场景覆盖 1440×960、390×844 触控及 320×568 触控，原 1360 宽追问和意见用例也通过。相同筛选命令的输出节选如下。

```text
8488c46
ℹ tests 5
ℹ suites 0
ℹ pass 0
ℹ fail 5

c411a60
ℹ tests 5
ℹ suites 0
ℹ pass 5
ℹ fail 0
```

## B6 追问回执

每侧每轮 20 笔，冷、热分别五轮，按轮交换先后。冷组禁 HTTP 缓存并逐次重载，热组同页收起对话再开。计时从发送按钮 DOM click 到浏览器解析持久化回执，不含模型回答。用同一脱敏 Markdown 搜索末段，按请求号重放，核对原回执、单封信、原交付、候选锚点及执行、交付、验收计数。窄屏开触控模拟，性能探针仍用 DOM click，功能用例用实际 tap。桌面原始行无 viewport 字段，`side=0` 是基准，`side=1` 是候选。各轮 p95 为第 19 小值，单位 ms。

| 宽度及缓存 | 基准逐轮 p95；中位数 [范围] | 候选逐轮 p95；中位数 [范围] |
| --- | --- | --- |
| [1440 冷](B6-pin.jsonl) | 16.1, 8.5, 7.3, 8.9, 9.4；8.9 [7.3, 16.1] | 17.3, 9.1, 6.8, 13.1, 8.5；9.1 [6.8, 17.3] |
| 1440 热 | 10.7, 8.6, 7.9, 12.2, 14.4；10.7 [7.9, 14.4] | 7.7, 9.6, 9.2, 14.8, 33.1；9.6 [7.7, 33.1] |
| [390 冷](B6-pin-390.jsonl) | 16.6, 9.4, 13.6, 7.8, 7.6；9.4 [7.6, 16.6] | 12.1, 8.6, 10, 10.1, 7.3；10 [7.3, 12.1] |
| 390 热 | 7.6, 5.7, 5.1, 7, 5.9；5.9 [5.1, 7.6] | 6.3, 5.2, 4.8, 5.6, 10.1；5.6 [4.8, 10.1] |
| [320 冷](B6-pin-320.jsonl) | 11.1, 5.2, 12.9, 6.5, 5.2；6.5 [5.2, 12.9] | 10.3, 5.6, 6.2, 5.8, 4.9；5.8 [4.9, 10.3] |
| 320 热 | 5, 7.6, 8.2, 15.2, 24.2；8.2 [5, 24.2] | 6.3, 5.5, 7.8, 11.6, 19.3；7.8 [5.5, 19.3] |

完整轮合计 1200 笔，逐笔重放新增信件 0，执行、交付、验收数保持 4、4、0。候选各组 p95 中位数最高 10 ms，低于 350 ms，未触发相对回退门槛。10 核，桌面和两次窄屏重跑开始时一分钟负载分别为 6.43、13.09、14.48。另有 Chromium 和 Node 并行，不能据此判断加速。窄屏探针见 `9eb10e8`。

窄屏首跑在收到回执并重放后，探针的独立只读 SQLite 连接执行 `SELECT * FROM mail` 遇到 `database is locked`。保留[390 完整的 5 组](B6-pin-390-interrupted.jsonl)与[320 完整的 16 组](B6-pin-320-interrupted.jsonl)，未完成组没有逐笔记录。按 `test/artifact-accept-perf.ts` 的做法，只给计时外的只读校验连接设置 `busy_timeout=5000`，未调整服务、回执计时或预算。两侧都从头重跑，首跑不混入统计。

入口 `app.js` 用 Node `gzipSync` 从 265460 B 变为 265512 B。AR-01 为 257366 B。基准与候选原脚本 SHA-256 分别为 `169f27cc041f31bef087d82d21525e6cc8118791a573575c7b9c987b52e4a45d`、`defaae855447ed1faf7a5f822ecbc0c62b7073d2d97a11e8d875794abf0cc2a6`。

## 缺口

没有做真机键盘、完整 Tab 往返、压力件、B5 切窗性能或实际回退演练。下一步由用户复看桌面、窄屏与阶段交付路径。未部署、未推送。
