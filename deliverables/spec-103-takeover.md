# Spec #103 接手交回

第四阶段尚未通过。`spec-103/integration@5e1fc8e` 已集成 #117 和 #119。#118 的隔离候选 `spec-103/stage4-candidate@4defa7f` 未合入。未切换正式服务，也未重演你已通过的「后台发现漏页 → 打开同一件工作 → 修复后交回」。

## 可以试用的成果

- [#120 报表试用说明](spec-103-report-continuation/README.md)。原信定位 621，在封存工程的副本加一条耗时 300 毫秒的测试记录后，榜上只剩测试记录和 591，原信及原工程不变。此验收有客观答案，无需用户决定。已集成到独立阶段五 `spec-103/stage5-integration@b7bc26d` 并[关闭工单](https://github.com/Naoki326/Pi-Switchboard/issues/120#issuecomment-8304768265)，#121 已解锁。未混入第四阶段。
- [#121 分用途选版证据](spec-103-purpose-selection/README.md)，含桌面和手机截图、各用途续作结果及真实离线成员回执。独立候选 `spec-103/stage5-121-candidate@b1494da`，未合入。
- [#122 实际剪辑样片与可重渲染工程](spec-103-media-fixture/README.md)，初剪与重剪的第 15 帧核实使用不同组合，另有从重剪版实际改转场并再次渲染的试改。独立切片 `spec-103/ticket-122@f2735f2`，未接入播放器。

## 新增验证与剩余缺口

| 工单 | 新增证据 | 仍未交回 |
| --- | --- | --- |
| [#117](https://github.com/Naoki326/Pi-Switchboard/issues/117) | `66ca0fb` 接受真实模型完整的一层承接回执，不补字段、不强迫接单。关页后，免费离线 Qwen3-8B 自主提出对 `P42231` 的具体核对目标和办法。工作台只建立一件关联工作，保留隔离核查限制。 | 已集成并[关闭工单](https://github.com/Naoki326/Pi-Switchboard/issues/117#issuecomment-8303908473)。只证明发现和承接，不称真实模型已经修好漏单。 |
| [#118](https://github.com/Naoki326/Pi-Switchboard/issues/118) | 两屏实际项目策略控件、停止后重启和重投、两跳原目标撤回、自动下单独叫停、100 项本机等待撤回且零误派，均有隔离证据。真实离线 8B 在无新消息时从实际方向和工位信息选择动画，工作台确实派发了一项试剪工作。 | 试剪尚无实物。补充清单调用说明后，真实 Qwen 再次选中动画和派出试剪；试剪执行只查了子件，未取得完整回答或交回文件。真实 Gemma 首次找到项目，但改写原话，策略写入被拒；复验把项目名当成任务关键词，没有找到项目，也未改策略。校验未放松。新短对话候选 `spec-103/ticket-118-natural-dialogue@8799412` 能在测试里先问一次再按原话只停对应工作。真实离线复核问对了，答清后却走错旧工具，没有停下来；仍未合入。协议测试证明远端未知不被当作终止，不声称实际提供方已终止。未达到整票验收。 |
| [#119](https://github.com/Naoki326/Pi-Switchboard/issues/119) | 去掉普通交付说明中重复的整体复核前提后，免费离线 Gemma 从同一阶段树只追加 B1、B2，读回 [实际 CSV](spec-103-workflow-orders-sample.csv)，在同一工作正式交付并完成。独立 SQLite 核对逐字节相符。 | 已集成并[关闭工单](https://github.com/Naoki326/Pi-Switchboard/issues/119#issuecomment-8304055806)。交付来自隔离订单样本，不是生产订单。 |
| [#121](https://github.com/Naoki326/Pi-Switchboard/issues/121) | 客户版甲不被迟到的乙覆盖，内部版可独立选乙行，两处均能打开各自封存工程和原表。真实离线成员留下客户版冲突并写入内部版。100 并发 1 生效、99 冲突。 | 那次成员执行最后未取得完整回答。缺含相关历史关系的脱敏旧库；旧 `child-review` 基线不能替代新报表选版基线。#121 已[按用户要求关闭](https://github.com/Naoki326/Pi-Switchboard/issues/121#issuecomment-8305933807)，未验项保留。 |

## 依赖与环境

GitHub 确认 #104–#117、#119–#121 已关闭。阶段四只剩 #118；阶段五的 #122–#123 仍按原生前置推进；#124 汇合 #118 与 #123；#125 等 #124。真实模型试验只用临时工作台和免费离线模型。没有把回环算作模型验收。正式入口和服务监听未切换。

## 证据入口

本机接续目录 `/private/tmp/sb103-continue.eBlaYv/`：

- `plan.md` 与 `decisions.tsv` 记录依赖、接手取舍与复核。
- `takeover/offline8/117-investigation-result.md` 与 `takeover/117-live/live-Nf6kUW/` 保留 #117 的单变量对照、真实首答和唯一关联工作。
- `takeover/offline8/119-close.md` 和同目录 `orders-Rqbc3e/` 保留真实追加、写后读回、CSV、SQLite 真值、正式交付与完成回执。
- `takeover/118-progress.md`、`118-ui.md`、`118-control.md`、`118-bench.md` 和 `118-remote-{red,green}.log` 记录 #118 的已有机制、实屏和范围限制。最终撤回路径在 `118-final-bench.log`，对照基线沿用。
- `takeover/118-{standards,spec}-review.md`、`118-stop-review-green.log` 保留一次独立审查及针对修正。`takeover/offline8/studio118-{yCNUwi,ZnoY0j,kQFf01,Kcrt7Z}/` 保留两条真实路径及定向复核；模型均已停止，未切换正式服务。
- `takeover/120.md` 是报表证据的版本核对；`takeover/review.md` 是独立复核。#121 的升级、选版、相邻性能对照和双轴评审分别见 `takeover/121-upgrade-report.log`、`121-candidate-affected.log`、`121-legacy-choice.log` 与 `121-{standards,spec}-review.md`。
