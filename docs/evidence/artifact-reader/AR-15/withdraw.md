# AR-15 固定索引撤除与坏包并存

基准 `d4a89f3` 已复现 P2。临时 Git 固定树先发布 first、second，另有本交付专用的 first 预览。下一次项目索引只列 second，模块字节与摘要不符。发布按预期拒绝，但旧交付的 `/views/first` 仍返回 200。预期 404。

```sh
node --test --test-name-pattern='固定索引撤下' test/artifact-catalog.integration.ts
```

专项用例 `9a4927d` 修前断言 `200 !== 404`，修后 `ℹ pass 1`。旧交付和预览的 first 模块均返回 404，目录只列 second，模块与上一有效版逐字节一致。重试坏包、旧代发布和旧预览都不能恢复 first。专项仅使用合成包、临时 SQLite 和本机回环服务，未执行模块。

## 修复与复验

原来整批校验抛错就跳过发布事务。现在先解析固定索引。索引本身无效时不推断撤除。包校验或版本冲突失败时，只保留旧目录与索引 ID 的交集。事务复核项目和代次，同时清理已过期预览。保留旧根和树用于读取有效模块，不把失败代标为已发布。旧副本查询不能把裁剪后的目录当成完整索引。

```sh
npm run check
node --test --test-name-pattern='无效索引不撤除' test/artifact-catalog.integration.ts
node --test --test-timeout=65000 test/artifact-{studios,catalog,read,author,onboarding}.integration.ts test/artifact-view-help.test.ts
git diff --check d4a89f3
```

静态检查和差异检查通过。相关测试 `ℹ pass 22`，`ℹ fail 0`。重复 ID 不触发撤除。临时移开新树中的 second 模块对象后，旧目录只剩 second 1.0.0，未提前发布 third。恢复对象并重试同一代后，一次读到 third 1.0.0 和 second 2.0.0。另覆盖缺模块、同版冲突、并发换代、工作室隔离和旧交付接续。

## 性能范围

用 `node --input-type=module` 单次计数。`catalogFixture.start` 先后建立两个不同根的相同百包树，再建立移除 pkg0 且替换 pkg99 模块字节的树。造树后只在调用进程按 `ChildProcess.prototype.spawn` 的 Git 子命令计数。三次 `recordViews` 均为 `rev-parse` 一次、`ls-tree` 和 `cat-file` 各三次，与 [批读记录](startup.md) 的次数一致。前两次发布后 `visibleViews` 各零次 Git。旧交付 HTTP 目录按序返回 100、100、99 包。未统计服务子进程，也未测延迟。

按本次范围未跑长基准或浏览器，不据此判定 B3 通过。后续如需完整验收，补测 B3 冷热和失败后旧副本查询耗时。未部署或推送。
