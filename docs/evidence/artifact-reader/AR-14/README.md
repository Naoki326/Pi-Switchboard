# AR-14 主读整份交付验收

后续复核见[私聊验收与换人接续](inbox.md)。`2c9c5e7` 已让私聊与工作页共用封存作品校验，补齐换人接续正文，并重跑完整 B6。下文保留早期基准与当时的缺口。

已接通主读整份交付验收。`9936c6c` 为基准，`ffa058a` 实现，`66b9c9f` 修复换窗滚动并补浏览器与 B6 用例。未全验，桌面、手机和降级路径待用户复看。未部署、未推送、未跑 B4。

## 已核对

- 现场和阅览器复用 `Action`。验收请求只含 `runId / revision / latestRunId / versions`。主窗按当前交付显示入口，副窗和片段不发起验收。工作页保留 `b194b94` 的取消位置。确认框同时列出所读、最新交付、采用和上线记录。要求版本和最新执行在打开确认框时固定。
- `/accept` 在写事务外核实封存材料字节，事务内核对清单摘要、资源引用和原验收条件。清单丢失、材料缺失、缺引用均未写入，恢复后并发提交只产生一条 `acceptances` 和一条 `acceptance_checks`。只加载执行说明、区块请求失败时，主读不显示验收。未改邮件动作，邮件路径不经过此次 HTTP 资源预检。
- 隔离库与 lab。`npm run check` 通过。`node --test --test-concurrency=3 test/{accept,after-accept,cancel,project-move,continuity,decision-delivery,delivery-facts}.test.ts` 34/35。覆盖旧周期、退回、执行中、待决、无交付人、要求和最新执行变化、同树异稿、归档恢复、重启及继续推进。默认 Node 22 缺 `worker_threads.locks`，按运行环境切至 Node 26.15.1 后测得以上结果。
- `npm run build` 后以 `CHROME` 指向 Chromium 145.0.7632.6。`node --test --test-concurrency=2 test/{after-accept,delivery-facts,cancel,project-move,continuity,artifact-panes,work-library}.browser.ts` 首次 18/24。`artifact-panes` 互换时按钮改变滚动位置，基准也有位置回零。修复后用最终前端独立构建复跑 `node --test test/artifact-panes.browser.ts` 5/5，含本地 #8 两版、切窗、横竖屏与返回。`node --test --test-name-pattern='长材料首屏|长交办材料' test/artifact.browser.ts` 4/4，覆盖取消入口、归档与恢复。
- `node --test test/after-accept.browser.ts` 用临时服务对读旧稿和新版，验收旧稿后检查原交付接续、两次验收、历史跳转。另以缺损清单、一次区块 409、恢复、并发修改要求核对禁用和最终 SQL。截图仅在本地 `.scratch/screens/reader-accept-{1440,390,320}.png`。触控为 Chromium 模拟，不是手机真机。
- 基准隔离副本复跑 `node --test test/project-move.{test,browser}.ts` 同样三处失败。单元使用已停用的旧版本地查询，1360 和 320 浏览器深比较多出 `candidates: []`。不改无关测试。

## B6 复跑

在隔离目录用 `git archive 9936c6c` 取基准，链接只读依赖。两份代码分别执行 `npm run build`。以 `AR_BASE=.scratch/base CHROME=<Chromium 路径> node --test test/artifact-accept-perf.ts` 运行。原始数据见 `B6.json`。固定 `test/artifact-fixture.ts` 的 report，SHA-256 `7c2ff71b850fbf0ccd0403c7ea6c479dba72d2bce5297cbb2cb0468b023d8489`。10 核，启动前负载 16.57，多个测试并行，不作提速判断。

基准无阅览器验收，以现场同版确认对照。候选为 `ffa058a` 加 `66b9c9f` 的样式，测量期间未替换构建。后续换窗位置恢复不在此次计时路径内。基准和候选 app.js SHA-256 分别为 `cb8ee8e1876fb9f71ad2de35b318e4363649242f578d14332f213a6dd83203ea` 和 `38558c9d0034b884c63593a23e591b81a4a2e930979b6259dbeba4f87308337e`。

按设备、禁用或启用浏览器 HTTP 缓存分组，不清操作系统和 SQLite 缓存。每轮 A/B 各 20 次。浏览器内 DOM click 捕获至应用解析成功回执，含数据库等待，不含打开确认框和刷新。以任务、所选 runId、acceptedAt 对照 SQL，不增加协议外请求 ID。逐次重放并核对联表一行、执行仍四条、信件与模型请求零。首次探针复用同 URL 导致旧回执，断言捕获并作废，改为每次新页面。未覆盖大资源压力、AR-01 累计对照和独立回退演练。下一步补缺项并复看双端，不能据本记录勾完成。

## 实测结果

最终 `node --test test/after-accept.browser.ts` 3/3，含搜索选段后整份验收和旧周期入口不可用。

B6 已记录 36/40 组，共 720 次首次确认及等量重放，已记录组无多写。390 热缓存第 4 轮基准准备时，夹具重置临时库遇 `database is locked`，整次探针失败，手机热缓存双方各缺两轮。仅对探针的独立数据库连接补 `busy_timeout=5000` 和 `BEGIN IMMEDIATE`，不改变服务计时或生产配置。修正后尚未重跑，不能判 B6 通过。下表单位 ms，冷为禁用 HTTP 缓存。

|宽度|缓存|入口|各轮 p95|中位数|范围|
|---|---|---|---|---|---|
|1440|冷|base|7.4, 4.2, 8.2, 3.5, 2.7|4.2|2.7 至 8.2|
|1440|冷|reader|4.3, 4.8, 5.0, 3.3, 3.8|4.3|3.3 至 5.0|
|1440|热|base|3.2, 3.4, 13.0, 15.7, 14.6|13.0|3.2 至 15.7|
|1440|热|reader|4.8, 4.6, 23.2, 27.3, 38.0|23.2|4.6 至 38.0|
|390|冷|base|7.4, 40.2, 7.5, 4.5, 10.9|7.5|4.5 至 40.2|
|390|冷|reader|9.0, 8.0, 8.9, 4.6, 11.5|8.9|4.6 至 11.5|
|390|热|base|9.1, 4.1, 4.3|4.3|4.1 至 9.1|
|390|热|reader|10.0, 7.4, 6.6|7.4|6.6 至 10.0|
