# AR-16 隔离计算核验

**阶段结论：不通过，暂不接实际包。** 基准 `edd8cd1`，实现 `e401a2d`，浏览器测试和首轮清理修正 `1a51e59`。宿主入口未引用计算模块。保留通用阅读和声明式视图，不运行任意 HTML，不以同源替代隔离。

## 已验证

- 运行 `npm run check`、`node --test test/view-isolation.test.ts test/artifact-contract.test.ts`、`npm run build`。类型检查和构建成功，10 项单测通过。基准及候选 `dist/app.js` SHA-256 均为 `408e6525ce7c0c84cf6b498c0b803b44401111a47671a698c1cd482e6e78846b`，`gzip -nc` 为 256956 字节。
- 设置 `CHROME` 和已核对的 `ARTIFACT_SAMPLES` 后运行 `node --test test/view-isolation.browser.ts`。Chromium 145.0.7632.6 的模块 Worker 在无同源页直接启动失败。改用固定普通 Worker 在内部导入单文件 ES 模块。仅运行合成测试模块。真实第 13 镜仅作文本。启动、真实点击、拒绝模拟点击、异常和限额断言走到超时检查。AR-17 仍须验证 `tree: unknown`，宿主只接受明确覆盖的 `Target`。
- 忙循环超时后等到 261 ms 时，页面只剩主框架，但 Playwright 仍报告 1 个 Worker。未达到 250 ms 清理门槛。100 次键入至读回 p95 为 2.48 ms，单次故障期间的观测，不能代替全矩阵。下一步核实存活实例与端口、对象 URL 生命周期。
- `B7=1 node --test test/view-isolation.browser.ts` 另测文本夹具的开启和抛错恢复，不代表 AR-18 成品。`node test/artifact-perf.ts --case B4 --ref edd8cd1 --baseline .scratch/base --dataset T` 在独立副本交替测无包正文。首次基准目录缺日志路径，修正后重跑受时限截断。不重开 B4。未完成项不判通过。

真实资料与临时日志仅留工作树 `.scratch/`。未部署，未调用真实模型，未运行作品代码。未测 WebKit、真机或内存硬隔离，未做验收写入。交互待用户复看。
