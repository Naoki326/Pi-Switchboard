# AR-01 主干浏览现场

`744b888` 的 #5 目录定位、#6 原文、#8 两版切换与列表返回、#1 补丁展开和下载均通过。真实样本与脱敏替身分开运行。暂停页面后点击超时，恢复后同一入口可用。这里只记录浏览行为，不代表 B0 或整个 AR-01 通过。

## 主干实际行为

- #5 从目录跳到原件第 84 行。标题文字和行号与原件一致，标题中心未被遮挡。#5、#6 展开的原文散列分别与冻结输入一致。
- #8 从列表进入时读第二版。阅览器改读第一版，关闭后工作页仍选第二版。要从列表重读第一版，须先在工作页切换执行记录。返回列表后查询和焦点保留，再打开时 URL、工作页、阅览器和原文散列均指向第一版。未把阅览器内的临时选择当成工作页记忆。
- #1 打开 `src/例.ts`，核对删除行和新增行。下载完整补丁，与 `test/artifact-fixture.ts` 的 `patch` 逐字比对。未执行作品代码。
- 负例先等入口可见，再用 Chromium 调试协议暂停页面脚本。点击必须抛出 Playwright `TimeoutError`，恢复后点击并等到正在阅读区域。没有用不存在的选择器代替无响应。

## 复验

Node 26.15.1，Chromium 145.0.7632.6，隔离服务和 SQLite。`dist/app.js` SHA-256 为 `408e6525ce7c0c84cf6b498c0b803b44401111a47671a698c1cd482e6e78846b`。产品构建与基准相同。候选仅含测试和记录，使用合并方的 `test/artifact-baseline.ts`。该文件的 `expected` 给出四份原件的完整交付 ID、周期与 SHA-256。

预先设置 `CHROME` 和只读 `ARTIFACT_SAMPLES`，在工作树执行：

```sh
npm run build
npm run check
node --test test/artifact.test.ts
node --test test/artifact-baseline.browser.ts
( unset ARTIFACT_SAMPLES; node --test test/artifact-baseline.browser.ts )
```

构建和类型检查通过，单元 13 项通过。两次浏览运行各覆盖桌面 1440×960、1360×900，触控模拟 390×844、320×568 和横屏 844×390，另各跑一次无响应负例。无失败、无跳过。未提供原件时只测替身。

本地证据在 `.scratch/artifact-reader/AR-01/{real,substitute}/<宽度>/`，不提交。`trace.json` 记录网络响应、触点坐标、命中标签、章节位置、路由和原文散列。`5-entry.png`、`5-section.png`、`5-source.png`、`6-source.png`、`8-latest.png`、`8-old.png`、`list.png`、`8-restored.png`、`1-patch.png` 对应现场。每个真实视口五个指定交付的 `/report` 均返回 200。浏览期间未见页面异常、外联或写请求。

## 边界

触控使用 Playwright `tap`，原生下拉使用 `selectOption`。已检查搜索输入、Tab、Esc 和焦点回位。390 宽搜索框聚焦时把视口高度缩到 500，留存 `keyboard-resize.png`，只模拟可用空间缩小。未验真机软键盘或系统选择器，交互待用户复看。没有实现原型的专业视图，也未测冷热性能。下一步合并共享夹具和独立 B0 结果后再判断 AR-01。无产品改动，未部署或演练服务回退。
