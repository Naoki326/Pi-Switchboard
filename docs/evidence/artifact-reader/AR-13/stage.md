# AR-13 独立作品换人补齐

`4226585` 修复了接手人拿不到修订正文的问题。阶段稿不进入正式封存，原稿和补齐后的回应可分别读取。换人补齐后没有验收记录。

## 复现与修复

基准 `8488c46` 加回归用例 `12464a2` 已复现。独立工作交回原稿后，针对所选段落提交两行意见。负责人调用 `prepare_artifact` 暂存完整新稿，`deliver_feedback` 只核实第一项。阶段记录为 `verified / pending`。转交负责人后，从这份阶段成果补齐第二项。回环提供者收到原稿正文与阶段说明，整份请求没有阶段正文。断言报 `AssertionError [ERR_ASSERTION]: 缺少阶段稿正文`。

只读核对临时 SQLite。阶段执行在 `artifact_drafts` 留有正文，在 `artifacts` 没有正式快照。阶段的 `runs.output` 只有说明。缺口在补齐材料，不在正式封存。

`src/feedback.ts` 只在补齐原稿有独立作品的 `report` 时，按所选阶段执行编号取出已保留的清单，核对内容散列，标为非正式阶段稿并加入意见上下文。原稿和选段仍按首次意见读取。没有复制会话、信件或活动记录。阶段稿校验失败时，受理事务回滚，不用说明替代。未改 `server.ts`、封存、验收或交付视图。沿用 ADR-0004、ADR-0005。

## 验证

Node 26.15.1，临时服务、SQLite、lab 回环提供者和真实 Pi 工具。先将 `8488c46` 归档到工作树内 `.scratch/base`。使用本机 Chromium，`TMPDIR` 指向本树 `.scratch`。

```sh
node --test --test-name-pattern='独立作品换人' test/feedback-items.test.ts
npm run check
npm run build
ARTIFACT_MAIN="$PWD/.scratch/base" node --test --test-concurrency=3 test/feedback*.test.ts test/artifact-author.integration.ts test/artifact-finalize.integration.ts test/artifact-retry.integration.ts test/after-accept.test.ts
CHROME="$CHROME" node --test --test-concurrency=1 test/feedback*.browser.ts
CHROME="$CHROME" node --test .scratch/stage.browser.ts
node --test test/accept.test.ts
```

- 同一复现用例由失败变为通过。检查接手人实际请求中的两份正文和私聊标记缺席，逐项核对执行编号、原版锚点、原稿和最终作品。改坏阶段正文后，不派发也不新增执行。静态检查、构建通过，相关测试 41/41。兼容用例用本次基准而非远端主干。
- 用修复版重启首次失败时的临时库，从旧阶段再次补齐。没有重新暂存第一项。两项均核实，重放请求返回同一执行编号。阶段稿散列不变，`artifact_deliveries` 无阶段记录，`artifacts` 只有原稿和最终稿，`acceptances` 为空。
- 既有浏览器测试 7/7。临时脚本按 `test/feedback-items.browser.ts` 的操作改用独立作品，1440×960、390×844、320×844 共 3/3。搜索原稿并选择片段，提交两行意见，转交后重新打开，补齐并打开第三次回应，核对正文。两次重发均返回原编号，每项工作仍只有三次执行。脚本和截图仅在本树 `.scratch/`。
- `test/accept.test.ts` 在候选与 `8488c46` 归档各 1/2。第 32 行预期 `loadOrders`，实际为 `沙盒文件操作失败：1`。指定旧稿验收用例通过。未改验收逻辑。

本次限时修复未重测 B6 冷热五轮，也未测真机、真实模型或生产数据。不沿用旧数据判定本次性能。下一步在合流后重测 B6 并复核基准沙盒失败。桌面和手机交互待用户复看，AR-13 未全验。
