# AR-16 退出独立复查

**专项通过，未做完整验收。** 基线 `e031e7c` 在 `new Worker()` 抛错时漏关尚未转移的 `port2`。回归用例 `80b7414` 在启动页 `pagehide` 记录到 `unclosed runner ports at pagehide`，`1 !== 0`。这证明少了一次显式清退，不证明销毁页面后仍有永久泄漏。`5c70510` 在启动异常分支关闭该端点，再按原路径报告 `unsupported`。`293ab31` 补测下载中断和构造失败的清退时间。没有调整运行时限或验收预算。

## 旧证据能证明什么

旧测试逐次核对正确文本、Playwright Worker `close` 和 iframe 消失。这能证明 20 个 Worker 退出。`window.counts()` 只包裹顶层页的 MessageChannel，只检查集合中端口的两个监听属性。它看不到 `addEventListener` 或转移后的端点。对象 URL 只有全程总数。404、主动关闭和 QuickJS 忙循环也不能代替无响应超时。

基线等 Worker 创建后才聚焦输入框并等待挂载信号。本机复跑时 `assert.ok(during > 0)` 失败。100 次按键都在超时后发起，不能当作忙时输入。现在先填入并聚焦，观察到 `mount` 发出后才按键。仍分别要求超时前发起的按键和全部按键 p95 ≤150 ms，超时后清退 ≤250 ms。

## 真实浏览器结果

Chromium 145.0.7632.6，1440×960，Apple M4，10 核，启动时一分钟负载 5.97。末次单轮使用隔离回环服务和两版经核对的第 13 镜文本。只运行合成测试模块。前两种无响应 Worker 由 Playwright 替换运行时响应，仍创建真实 Worker，分别确认收到连接、收到 `mount`。忙循环使用实际构建的 QuickJS。

| 故障 | 回调 | 发起至回调 ms | 回调至 Worker close ms | 回调至观察到清退 ms |
|---|---|---:|---:|---:|
| 下载不返回 | timeout，浏览器报告 ABORTED | 3001 | 未创建 | 18 |
| Worker 不回 ready | timeout | 3029 | 3 | 19 |
| 收到 mount 不回结果 | timeout | 3048 | 1 | 18 |
| Worker 脚本抛错 | compute | 8 | 0 | 6 |
| Worker 构造抛错 | unsupported | 未计 | 未创建 | 28 |
| QuickJS 挂载忙循环 | timeout | 132，自 mount 发出 | 3 | 6，iframe 消失 |

下载、握手和首次结果共享原 3000 ms 定时器。表中跨进程时间使用同机毫秒钟，包含事件递送和轮询，0 表示同一毫秒。从发出挂载到收到超时回调，发起 59 次按键，按下至读回正确值 p95 为 6.54 ms，全部 100 次为 4.21 ms。更新忙循环从发起至退出 103 ms。挂载、更新、销毁期间主动关窗至退出分别为 69、78、104 ms。正文、滚动、双窗选择和迟到回调断言通过。意外请求或页面错误 0。

## 20 次开关

同页连续打开，逐次核对真实文本、Worker 退出、iframe 移除和宿主端口清理。启动页探针跟踪收到的端口和自建通道，成功转移给 Worker 后由其 `close` 证明生命周期结束。每次 `pagehide` 未关闭且未转移的端点均为 0。20 个对象 URL 按原 URL 逐一核销。含其他故障用例全程创建和撤销各 43 个。

| Chromium 观测 | 打开前 | 首次挂载 | 20 次关闭后 | 再注入五种启动故障后 |
|---|---:|---:|---:|---:|
| CDP `JSEventListeners` | 13 | 22 | 13 | 13 |
| CDP `Runtime.queryObjects` 宿主页 MessagePort 对象 | 0 | 2 | 0 | 0 |

监听器数含测试自身，比较同一页面前后差值。关闭时先检查显式释放，再丢弃测试持有的视图句柄。CDP 采样前执行 GC，不计入退出耗时。宿主页对象计数不等于浏览器原生句柄数。没有扫描原生堆。

正常关窗至 Worker `close` 原始序列，单位 ms，保留三位小数：

```text
1.501 1.707 1.597 1.520 0.990 1.011 1.388 0.796 1.554 0.847
0.885 0.941 1.794 1.445 0.968 1.009 0.951 1.208 0.755 0.918
```

## 复验

设置 `CHROME` 和 `ARTIFACT_SAMPLES`，不启用 `B7`。本地 `.scratch/isolation.jsonl` 保留逐次数据。以下命令均通过，单测 4 项、浏览器专项 1 项。

```sh
npm run check
node --test test/view-isolation.test.ts
npm run build
node --test --test-timeout=35000 test/view-isolation.browser.ts
```

SHA-256 前 16 位。两版样本 `9d2a81e7bc9f6823`、`a899c2740c10261e`。候选宿主 `20edb01af33d88c4`，桥 `ecaadc98c2be44c6`，Worker `2adaa81586152e3b`。

本次只复查退出，不作性能对比。未重跑冷热 B7、B4、跨浏览器、真机或完整业务链，不替代后续全量验收和用户复看。未部署。
