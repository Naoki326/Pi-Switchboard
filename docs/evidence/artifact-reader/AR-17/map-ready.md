# B5 首个 map 超时

`e031e7c` 构建后运行 `node test/view-surface-b5.ts --smoke 390`，首个 map 报 `page.evaluate: Error: target timeout`，尚未测到 Surface。见 [AR-10 复现](../AR-10/map-ready.md)。这不是 Surface 更新耗时的样本。

`bbfa9df` 仅修导图，未改 Surface 或 B5 探针。类型检查、构建和相关单元见 [AR-10](../AR-10/map-ready.md)。在同机 Chromium 145.0.7632.6 依次运行：

```sh
for w in 390 320 1440 1360; do
  node test/view-surface-b5.ts --smoke "$w"
done
node --test --test-name-pattern='isolated pair' test/view-surface.browser.ts
```

四宽都退出 0。每宽冷、热各 1 轮，每轮 map 与 Surface 各 2 次。32 次均连续两帧命中目标，页面无滚动，错误列表为空。另测桌面与手机双图对照、源码行切换及降级，通过。未测依赖外部图集的 frames 分支。

[最终四次命令的原始记录](map-ready-smoke.jsonl) 按宽度顺序拼接，每组首行为环境，随后为冷、热数据。`dispatch`、`first`、`total` 单位为毫秒。部分 `total` 超过 150 ms。两次样本的 p95 只是较大值，不据此判断性能通过。完整 B5 另行调度，交互待用户复看。
