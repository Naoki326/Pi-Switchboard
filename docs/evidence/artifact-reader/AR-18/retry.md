# AR-18 项目视图读取页外区块失败

复核结论：P2 成立。按实施计划 AR-14、AR-18、R2、R8 和 ADR-0004，插件自身失败不影响原作。已知正文区块读取失败时仍可阅读其他区块，但不能验收整份交付。回正文应说明缺口，重新核对所读版的失败区块后才能解除这项阻断，提交仍由服务端复查。

基线 `317141d`。`projection.ts` 通过 `reading.readSection` 读取投影数据和锚点。请求失败后 `useArtifact.ts` 清掉失败的请求缓存，保留未解决的区块，但只通知界面不可验收。正文只在当前页提供区块重试。回到第一页时，用户看不到第九节的失败原因和重试入口。

## 复现与修复

- 红测 `b6daac9`。临时服务和 SQLite 存入分页稿件，项目视图读取第九节。第一页验收原本可见。第九节返回 503 后，视图退回第一页，正文可读，验收消失。`node --test test/view-retry.browser.ts` 报 `AssertionError [ERR_ASSERTION]: 回正文后应说明哪一节读取失败，为什么不能验收`。
- 修复 `bcffc81`。`web/reader/useArtifact.ts` 按所读快照保留失败 ID 和在途请求数。`web/Artifact.tsx` 在验收位置展示失败章节、阻断原因和“重试读取此节”。重试沿用原 taskId、runId、digest 和区块 ID，不重开插件，不跳页。失败清空后刷新通用视图的缓存读取，不重新发起其他失败节的请求。未改 `Body.tsx`、投影或服务端。
- 绿测 `✔ 项目视图读取页外区块失败，回正文重试核对成功后才能验收`。第九节首次重试返回 HTTP 200 但内容属于第一节，仍不能验收。下一次重试挂起时按钮显示正在重试，仍不能验收。放行后比对临时服务返回的第九节完整数据，第一页验收恢复，翻页能读到该节且没有重复请求。桌面另对第十、十一节注入 409，先恢复任一节仍阻断，两节都恢复才显示验收。

## 有界验证

Node v26.15.1，Playwright 驱动 Chromium 145.0.7632.6，临时服务使用 lab 提供者。按顺序执行构建后再运行浏览器。`dist/app.js` 的 SHA-256 基线为 `c3505764a12385d619da7aafcc824f29e8ce1e4876cbe4ff8f4de9e1b790fa24`，候选为 `b6cddd5da3d4d87a7fb100f97093739b240a9a23d5ac3950e12182e4ac8b729a`。

```sh
source "$HOME/Pi-Switchboard/.scratch/artifact-run/env.sh"
unset AR18_B7
npm run check
npm run build
node --test test/view-retry.browser.ts
node --test --test-concurrency=2 test/view-retry.browser.ts test/view-lifecycle.browser.ts test/after-accept.browser.ts test/artifact-body.browser.ts
node --test test/view-lifecycle.test.ts test/artifact-accept.test.ts test/accept.test.ts test/artifact-read.integration.ts
```

静态检查和构建通过。浏览器 7 项通过，专项 18 项通过，均无失败或跳过。专项包括服务端拒收损坏封存件、重检现行要求和按指定交付验收。新用例在 1440×960、1360×844、390×844 和 320×844 验证，后两种使用触控模拟。截图仅留工作树 `.scratch/screens/view-retry-{1440,1360,390,320}.png`。

本轮不运行 B7 大基准，无冷热对照数据，不作性能结论。未做回退演练、手机真机及横屏软键盘检查。桌面、手机和退化路径待用户复看，不据此关闭 AR-18 整体验收。

## 多节失败时逐节恢复

独立复核发现：同页两节失败，在页首重试其中一节成功后，提示已换到另一节，正文却仍显示两节失败。旧用例只检查最后全部恢复。增加四宽中间状态断言，`9bc7c99` 等待第一个恢复的段落超时。

`7884ed0` 按所读版本记录从失败中恢复的章节，复用同一份已核实对象，不重建整个阅读对象，不自动重试其他失败节。第一次重试时两节合计请求数必须是三次，正文仅剩一处失败，验收仍阻断。第二次成功后两节均可读并重新提供整份交付验收。

`artifact/retry-many`：`npm run check && npm run build`；`node --test --test-concurrency=1 test/{view-retry,view-lifecycle,artifact-line-text,artifact-summary,artifact-map}.browser.ts`，16 项通过，0 跳过；再单跑重试四宽 1/1。异常挂载恢复 3138.3 ms，关闭后 Worker 和对象 URL 均为零。这是单次故障检查，不是完整性能分布。记录：`retry-many/.scratch/{red,green,many}.log`。
