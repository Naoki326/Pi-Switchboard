# AR-15 固定索引撤除与坏包并存

基准 `d4a89f3` 已复现 P2。临时 Git 固定树先发布 first、second，另有本交付专用的 first 预览。下一次项目索引只列 second，模块字节与摘要不符。发布按预期拒绝，但旧交付的 `/views/first` 仍返回 200。预期 404。

```sh
node --test --test-name-pattern='固定索引撤下' test/artifact-catalog.integration.ts
```

修前断言 `200 !== 404`。仅使用合成包、临时 SQLite 和本机回环服务，未执行模块。
