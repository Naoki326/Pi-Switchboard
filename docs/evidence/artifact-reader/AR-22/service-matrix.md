# AR-22 服务与协作性能复测

**以下为早期试跑及当时缺口，不是最终状态。** 随后在 `da3c3ea` 完成追问和意见提交复测，结果见[汇总报告](README.md#性能记录保留观察不作交付门槛)。意见 800 笔提交及重放正确，390 热组超原相对预算；`5071681` 增加分段计时和逐笔交错，仅另做 40 笔诊断。按用户后续要求不再追加性能验收，保留以下历史记录。

## B6-13 正式意见

从 AR-13 的 `.scratch/b6.mjs` 恢复为 `test/feedback-perf.mjs`。在 `59a0aea` 运行 `python3 scripts/ar22-service.py --only B6-13 --baseline-current "$W/baseline-4ea"`。A 为 `0ad9b40`（产品 `4ea8176`），B 为本工作树候选。两侧构建完成，`app.js` SHA-256 分别为 `6d9042e74765956eecbdc17f8cb6b1a8273862c64d3c6a2825e1fa65d6eb1b5d`、`8d7cdacb081e5169be76087f1bca0ea93068fab66ecc1247decd61ee5516256d`。

[原始中断记录](B6-13-interrupted.jsonl)只含环境和 1440 冷组 A 第一轮。两侧临时服务已启动。首笔通过表单回执、原话、原交付、负责人及 SQLite 请求号核对，重放后探针误用 `replay.ok()`，抛出 `TypeError`。当时包含源交付在内共 2 次执行，信件和验收均为 0。未完成重放 ID 和终态核对，未进入 B。已改用 Node Fetch 的布尔属性 `replay.ok`；只做离线检查，未第二次启动基准。完整日志留在本地 `.scratch/ar22-onni4ll7/`。

修复后 `node --check test/feedback-perf.mjs` 通过。离线用 `node:vm` 单独调用 `measure`，模拟页面和库，重放返回原生 `Response`。A、B 两侧各 1 个正确回执通过，HTTP 409、不同 ID、重复行、片段错配各被拒绝。这只核对断言，不是浏览器或服务实测。全清单和 16 个单项 `--dry-run` 均能解析，组合选择只取依赖并集，未知编号、候选冒充 current 均被拒绝。

最终候选需从头复跑。A 无片段，B 带原版片段。真实 `ReviewOpinion` 压缩构建挂在最小宿主页，Playwright 填写并点击，捕获 click 到回执状态节点插入 DOM；不计表单准备、模型回复、重放及旁读。逐笔核对回复 ID、正式意见、原文、锚点、原版、单次执行，重放不得多写信件、验收或交付。1440 和 390 各测冷热 5 轮 × 20 笔，奇数轮 AB，偶数轮 BA。冷组逐笔清 HTTP 缓存，不重启 SQLite。不是整页轮询或真机测试，交互待用户复看。

## 串行复跑

在**最终候选提交的独立 Git worktree 根目录**运行。建议 detached HEAD，固定提交即可，不要求 detached。不能在主树或没有 Git 历史的导出目录执行。脚本取 `HEAD`，不含未提交的产品改动；候选必须已包含所选探针文件；Python 入口可用绝对路径调用。需要 Python 3.12+、Node 26.15.1、npm、只读 `node_modules`、完整 Git 历史和 `CHROME`。预先加载隔离环境，`ARTIFACT_SAMPLES` 指向已核对的四份只读交付 JSON 数组，也可传 `--samples 文件`。不传数据库。

```sh
python3 scripts/ar22-service.py --dry-run
python3 scripts/ar22-service.py --only B6-13 --baseline-current "$W/baseline-4ea"
python3 scripts/ar22-service.py --baseline-current "$W/baseline-4ea"
```

`--only` 接受完整编号，可重复指定；只构建所选依赖。单跑 B6-13 不使用交付样本。省略基线参数时从 Git 导出下列版本。目录参数只用来替代对应归档，需要可信、干净、完整的隔离源码（含 `src web test package.json tsconfig.json`），不沿用已有构建。当前基线必须包含 AR-01 探针和 `fixture` 的 `beforeReply`、`preload`，不能直接传裸 `4ea8176`。

|参数|默认提交|用途|
|---|---|---|
|`--baseline-current`|`0ad9b40`|`4ea8176` 加测试入口。05、07、06 和 13 的 base|
|`--baseline-ar01`|`adfcebe`|06 的 AR01|
|`--baseline-pre15`|`044eb6f`|15 百包与两包帮助，旧工具不列视图|
|`--baseline-pre19`|`7caec0b`|19 首次请求，旧工具无 `check_artifact_view`|
|`--baseline-reader`|`8488c46`|12、14 补跑基准。追问必须能打开阅览器和搜索；验收基准走入口按钮|

每次新建 `.scratch/ar22-*/`，各副本各自 `npm run build`，再在 `head/` 串行执行。只在副本内设置旧入口固定的 `.scratch/base`、`pre`、`ar01`。每次构建限 120 秒，每项探针限 1200 秒，旧脚本内部更短的超时仍生效。`manifest.json` 保存版本、构建摘要、样本文件摘要、逐项命令、环境差异、状态、日志与原始文件路径。原始数据在 `head/.scratch/` 或逐项 `.log`（04、19 CLI、12、14）。保留失败现场，不提交整个目录。构建失败停止，探针失败继续。退出 1 表示执行或输出异常，2 表示参数错误。`completed` 不代替完整预算核对。B6-13 在完整采集后另断言候选各组 p95 中位数 ≤400 ms，且没有超过相对回退门槛。dry-run 检查版本和入口文件，核对 current 产品源码与探针，输出计划，不构建、不启动服务、不读样本。

## 旧数据和缺口

|入口编号|历史证据（不是最终结果）|本轮要核对的内容与缺口|
|---|---|---|
|B1 02、03|[契约](../AR-02/README.md)、[旧稿](../AR-03/README.md)|解码校验 ≤80 ms、只读转换 ≤150 ms。脚本内对照 `readArtifact`，不是另起主干。历史行零更新另验。|
|B2 04|[采集](../AR-04/README.md)|十图 ≤2 s、重复采集零新增副本，旧版无采集。事务对照并入 05。|
|B2/B3 05|[收尾](../AR-05/finish.md)、[重试](../AR-05/retry.md)|普通和 `--draft` 分跑。持锁 ≤80 ms、普通收尾增量 ≤20 ms。另记 desk/report；冷热指连接，不是数据库冷启。|
|B2 07|[工具](../AR-07/README.md)、[修订](../AR-07/revision.md)|普通无额外模型往返、小稿暂存 ≤200 ms。每轮重开服务，未分冷热。修订专用 `.scratch/revision-b2.ts` 未入库。|
|B3 06|[三侧 HTTP](../AR-06/README.md)、[导出修复](../AR-06/export-fix.md)|AR-01、当前基线和候选测 desk/report；只有候选测索引、压力件和分段。首包 ≤128 KiB、≤200 ms。两侧全路由和满额导出临时脚本未入库。|
|B3 15、19|[目录及帮助](../AR-15/README.md)、[首次请求](../AR-19/README.md)、[预览](../AR-19/preview.md)|百包缓存命中 ≤100 ms、提示增量 ≤1 KiB、无主动示例、小包校验 ≤500 ms。CLI 全程与进程内校验分列。普通正文零扫描、零插件请求另验。|
|B6 12|[追问补跑](../AR-12/pin.md)|1440、390、320 分跑，≤350 ms，重发零增信。旧中断文件不拼接。|
|B6 13|[意见](../AR-13/README.md)、[后续改动](../AR-13/stage.md)|探针已恢复，本轮中断。旧数据不可沿用；仍缺最终版 ≤400 ms 和重放零增执行。|
|B6 14|[验收补跑](../AR-14/inbox.md)|1440、390，≤400 ms，重放零多写。没有 320；早期未满轮数据不用。|

按原探针复跑，不补造不存在的对照。检查冷热各 5 轮、每侧每轮 20 笔、交替顺序、失败和重试。报告逐轮 p95、中位数和范围；可比项变慢 >15% 且增加 >30 ms 也失败。固定先后顺序不等于轮间倒序。B6 为 Chromium 模拟视口，不能替代实机或用户复看。
