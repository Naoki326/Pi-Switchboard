# AR-14 私聊验收与换人接续

两个问题均在 `8488c46` 复现。`21ebc4d` 只加失败用例，`2c9c5e7` 修复并补测。私聊卡片现在拒收损坏作品，接手人能收到验收指定稿件及原交付说明。未改阶段稿规则、会话归属或数据库结构。沿用 ADR-0004 和 ADR-0006。未部署、未推送，交互待用户复看。

## 复现与核对

- `node --test test/artifact-accept.test.ts` 在 `21ebc4d` 上 0/3。通过 lab 的 `task_get` 取得真实卡片。相同长度但字节错误的资源仍被验收，报 `Missing expected rejection.`。直接继续和重开后启动负责人均报 `The input did not match the regular expression /指定初稿的独立正文/`。回环请求有说明，没有正文。用例中的稿件均为脱敏替身。
- 工作页原来在 `/accept` 路由单独检查封存资源，私聊直接调用写入函数。现在两个入口都先按工作与交付核实快照，在写事务外读原件，再在各自的写事务内复读身份、清单摘要和资源引用，核对原验收条件。私聊同时复核原信、签名和状态戳，回执与验收同一事务提交。强制回执写入失败后任务和核对表未变。并发重试只写一份验收和核对。文件后来损坏，工作页仍可重取回执。重开后旧卡仍能重取原回执，换交付则拒绝。旧报告没有作品也可验收，修改要求使旧卡失效。
- 之前接续只传 `runs.output`，换人不会获得原作者的会话。现在「继续推进」和重开后从上轮验收起步均把所选 `runId` 的封存稿件放入 `work.materials`，保留交付说明和核对。检查收到的正文、资源说明和未选新版不串入。清单损坏时直接继续回滚，不启动模型。未将二进制附件嵌入提示，交接的是完整清单、内联正文及资源引用。
- Node 26.15.1，临时服务、SQLite、lab。`npm run check` 通过。`node --test --test-concurrency=3 test/{artifact-accept,accept,after-accept,cancel,continuity,decision-delivery,delivery-facts,current-work,mail-work}.test.ts test/artifact-author.integration.ts` 48/48。
- `npm run build` 后使用环境中的 `CHROME` 执行 `node --test --test-concurrency=2 test/{artifact-accept,after-accept,delivery-facts}.browser.ts`，7/7。Chromium 145.0.7632.6 在 1440×960、390×844 和 320×844 通过 Pi `prepare_artifact` 交稿，打开私聊卡片后破坏摘要，点确认收到拒绝，验收表零行。恢复后在同一窗口提交，核对联表并从工作页继续，另一位负责人收到指定作品、说明和要求。原 1360 与 320 双窗选旧稿和验收历史也通过。截图仅留工作树 `.scratch/screens/mail-accept-{1440,390,320}.png`。
- 旧 `test/mail-control.test.ts` 在基准和候选都失败 6 项且未自行退出，80 秒到期结束。两侧 `node --test --test-force-exit test/mail-control.test.ts` 均 0/6。旧用例依赖已停用的同步本地查找，未改旧用例或恢复旧行为。新测试用现行查询得到卡片。

## B6 确认验收到持久化回执

在 `.scratch/base` 用 `git archive 8488c46` 取基准，链接只读依赖，两侧执行 `npm run build`。从候选执行 `AR_BASE=.scratch/base node --test test/artifact-accept-perf.ts`，使用同一 `CHROME`。[原始记录](B6-inbox.json) 为 40 组，每组 20 次。固定 `test/artifact-fixture.ts` 的 report，SHA-256 `7c2ff71b850fbf0ccd0403c7ea6c479dba72d2bce5297cbb2cb0468b023d8489`。基准与候选 app.js SHA-256 分别为 `e9978042e660e0f6a655bf2285e5e6a317a51fac42640bdf0140b9a154eabc6d`、`169f27cc041f31bef087d82d21525e6cc8118791a573575c7b9c987b52e4a45d`，去掉构建文件名散列后内容相同。

沿用项目探针，base 从现场、reader 从阅览器进入同一确认框。每轮交替，冷为禁用 HTTP 缓存，热为启用，不清系统和 SQLite 缓存。DOM 确认点击至应用解析回执，含数据库等待，不含打开确认框和刷新。800 次首提及等量重放，对照请求、回执、交付编号与联表，未见错误、多写或额外执行。各轮第 19 个有序样本为 p95，单位 ms。

|宽度|缓存|入口|各轮 p95|中位数|范围|
|---|---|---|---|---|---|
|1440|冷|base|4.4, 5.5, 9.0, 8.4, 11.5|8.4|4.4 至 11.5|
|1440|冷|reader|4.2, 6.8, 8.3, 7.6, 10.0|7.6|4.2 至 10.0|
|1440|热|base|10.3, 10.7, 25.7, 3.5, 4.8|10.3|3.5 至 25.7|
|1440|热|reader|22.2, 5.8, 4.0, 4.1, 3.4|4.1|3.4 至 22.2|
|390|冷|base|4.3, 5.8, 6.9, 3.5, 3.4|4.3|3.4 至 6.9|
|390|冷|reader|4.1, 5.8, 4.5, 3.6, 4.8|4.5|3.6 至 5.8|
|390|热|base|3.6, 3.3, 3.5, 8.6, 6.4|3.6|3.3 至 8.6|
|390|热|reader|2.6, 4.4, 7.7, 14.0, 10.8|7.7|2.6 至 14.0|

本样本未超过 400 ms 或相对回退门槛。10 核，开始时一分钟负载 9.05，另有 Node 和 Chromium 并行，轮间波动大，未剖析瓶颈，不判断提速。探针测的是普通报告验收，不代表私聊卡片或大资源散列耗时。

下一步补大资源与私聊计时、AR-01 累计对照、回退和真机验证。触控为 Chromium 模拟。桌面、手机和降级路径待用户复看，不据此勾选 AR-14 全项完成。
