# AR-11 主副窗与返回位置

**已提交实现，未通过验收。** 基准 `d184247`，生产前端 `8211942`，审查回归测试 `c235599`。同版副窗默认导图，跨版保留上下比较。关窗不改工作页原执行，从列表重进按主读版本恢复。未改服务端。真实两版互换丢位置，B5 未达标。交互待用户复看。

## 验证记录

隔离服务、Node 26.15.1、Chromium 145.0.7632.6。`CHROME` 指向本机浏览器；真实轮通过 `ARTIFACT_SAMPLES` 载入四份只读交付，按 `test/artifact-baseline.ts` 的完整 ID、工作、周期和 SHA-256 校验。真实材料与截图仅保存在本地 `.scratch/` 或临时实例。

- `npm run check`、`npm run build` 通过。`node --test test/artifact.test.ts test/mindmap.test.ts test/artifact-summary.test.ts` 24 项通过。
- 未设样本变量，`node --test test/artifact.browser.ts test/artifact-panes.browser.ts test/inquiry.browser.ts test/work-library.browser.ts test/artifact-images.browser.ts` 41 项通过。首轮发现移出归档后的返回链接错误，已修复后重跑。该轮起跑于最后两处审查修改之前。提交后 `node --test --test-name-pattern='独立成果阅读|长材料首屏' test/artifact.browser.ts` 6 项通过。
- `env -u ARTIFACT_SAMPLES node --test test/artifact-panes.browser.ts` 5 项通过，含 1440、390、320 宽视口、旋转、版本和列表返回；新增断言覆盖全屏导图继承正文所选节点、摘要跳至核对资料保留原视图。`node --test .scratch/review.ts` 另测同版副窗开关 20 次，活动 ResizeObserver 从 0 回到 0，未清点全部监听器。
- 真实轮 `node --test test/artifact-panes.browser.ts test/artifact-baseline.browser.ts test/artifact-body.browser.ts`。既有入口、原文、工作列表、正文与资源测试通过。新增双窗真实用例三种宽度均失败，未跑到该例的列表返回。复现：从列表打开 #8，新版主读、旧版参照，分别搜索两版 `play[11]`，均命中。设置主窗滚动 190、副窗 110，互换后桌面原主窗为 0，手机原副窗为 108。未放宽断言。

## B5 已加载窗切换

实际命令 `node --test .scratch/b5.ts`。复跑用 `mkdir -p .scratch && node --test docs/evidence/artifact-reader/AR-11/b5.ts`，归档脚本仅调整相对导入。原始成功轮见 [b5.jsonl](b5.jsonl)。先核对控件中心命中，计时从 DOM click 到两帧后验证目标版本、第 12 镜文本、正滚动量与目标中心命中。手机切页签，桌面互换。每种缓存状态每轮 20 次，按第 19 个顺序统计量取 p95，单位 ms。

| 视口 | HTTP 缓存 | 5 轮 p95 | 中位数 | 范围 |
| --- | --- | --- | --- | --- |
| 390×844 | 禁用 | 266.6, 238.3, 236.4, 236.6, 233.3 | 236.6 | 233.3 至 266.6 |
| 390×844 | 启用 | 250, 237.5, 233.3, 239.9, 217 | 237.5 | 217 至 250 |
| 320×844 | 禁用 | 233.3, 233.6, 249.9, 204.1, 204.1 | 233.3 | 204.1 至 249.9 |
| 320×844 | 启用 | 233.3, 249.8, 202.5, 205.5, 200.4 | 205.5 | 200.4 至 249.8 |

1440×960 首轮目标检查失败，滚动量 0、目标 y 892.016、高 59，没有有效轮次。手机各组均超过 150 ms。10 逻辑核，测前一分钟负载 8.54，期间 9.64，另有并行浏览器测试。缓存禁用与启用交替，不等同于新建冷会话。计时含两次动画帧等待，未定位瓶颈，不推断相对性能。基准无该切窗动作，未测相邻旧操作和完整冷热对照。未跑 B4。

下一步由接手分支修复互换位置并复测 B5，补全首页、动态、归档真实旧版入口、异常锚点和订阅释放验证。未演练回退，未部署、推送或调用真实模型。
