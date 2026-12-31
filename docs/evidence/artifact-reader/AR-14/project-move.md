# R7 项目迁移回归

三项失败均由测试沿用旧接口约定引起。`5914eac` 上修正测试后，原六项及新增的独立作品用例全部通过。独立交付验收、重开并移入项目后，仍能按原执行编号阅读。即使新交付的作品摘要值相同，只有新交付能取得项目包。未改产品代码。

## 根因

[AR-14 原记录](README.md) 在 `9936c6c` 和 AR-14 都报告这三项失败。`git ls-tree` 核对 `master@b194b94`、`9936c6c`、`66b9c9f`、`5914eac`，单元与浏览器测试文件分别始终是 `e242eb7` 和 `6f12b80`。`git grep` 核对四版的 `src/mail.ts` 和 `src/server.ts`，拒绝 `localOnly` 和按项目返回候选的条件均一致。本次在 `5914eac` 实跑复现。

- `d03bbc9` 的私聊用例用 `localOnly` 建卡。`dece3ae` 停用本地关键词查询。旧测试在 `POST /api/mail` 就被拒绝，未走到移出项目这一步。按[协作模型](../../../collaboration.md#实现对照)，现在先验证旧请求被拒且无调用，再由 lab 收件人通过 `task_get` 查询指定交付。核对回信只关联该工作，以这次查询的 lab 请求记录为基准。迁移后旧卡失效，新卡也不能从旧目录补充或复核。两次拒绝后新卡不变，无回执、无新增调用。
- 1360 和 320 两项都在第一次移入项目时多出 `candidates: []`。`f9f16d2` 引入父任务整体候选。`GET /api/tasks` 为项目顶层工作列出候选，独立工作不带此字段。测试逐次深比较完整工作，移入两个项目均须为空数组，移回独立后须与初始对象完全相等。保留取消、草稿、路由、页面宽度和调用次数检查。

## 同一工作两次交付

依据[工作生命周期](../../../task-lifecycle.md#哪些记录属于同一件事)和 [ADR-0004](../../../adr/0004-accept-specific-delivery.md)，以两次真实 lab 交付核对原版。临时项目用 `sample('target')` 提供兼容包，没有执行包或作品代码。

- 独立工作封存快照，验收并重开。通过 `/tasks/:id/project` 关联项目，再在同一工作交付相同内容。两版摘要值相同。新版 `/artifact/views` 唯一选中 `target`，模块摘要值与测试包相符。
- 旧版 `/artifact` 与迁移前完整相等。按原摘要值读取 `/sections/s`，区块内容逐字段相符。旧版 `/views` 无包、无匹配，直取 `/views/target` 返回 404。
- Chromium 在 1440、390、320 宽从旧版链接打开阅览器，确认所读编号和正文。切到新版出现 `target`，切回旧版入口消失，原文可读。浏览器没有请求视图模块。

## 复验

Node 26.15.1，Chromium 145.0.7632.6，`CHROME` 指向本机浏览器。使用隔离 SQLite、临时回环服务与 lab。

```sh
npm run build
node --test --test-timeout=45000 test/project-move.{test,browser}.ts
node --test --test-timeout=60000 --test-concurrency=2 test/{accept,after-accept,cancel,continuity,delivery-facts}.test.ts test/artifact-catalog.integration.ts
npm run check
```

构建通过。迁移用例原始结果摘录如下。新增用例首次将区块内的操作按钮一并读作正文，改为精确比较可见正文段落。相邻回归 28/28 通过。

```text
5914eac
ℹ tests 6
ℹ pass 3
ℹ fail 3
+   candidates: [],
Error: 旧版本地查询已停用，请刷新后重新发送。

修正后
ℹ tests 7
ℹ pass 7
ℹ fail 0
```

`npm run check` 仅报已知的 `test/view-lifecycle.browser.ts:168` TS2551，由主任务处理。未跑性能，触控为模拟，交互待用户复看。本记录不代表 AR-14 全项通过。
