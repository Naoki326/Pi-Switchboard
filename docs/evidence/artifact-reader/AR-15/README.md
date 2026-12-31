# AR-15 项目视图目录

基准 `044eb6f2952f3a82e349111da68a9ef3b129b2fe`，实现 `3eef1f017ae84bf9d41e2bfb09b949992a9b0fa1`。分支 `artifact/15`。未部署。仅临时服务、lab 和合成夹具，未执行视图模块。

## 结果

`npm run check`、`node --test --test-timeout=30000 test/artifact-{catalog,read,author}.integration.ts` 通过，6 项。真实项目筛选起点装入两包，空索引撤除，指定旧交付接续未回灌。隔离 Git 树、SQLite 与 HTTP 用例核对预览隔离、缺模块、同版本异内容、并发、新版重启、降级、迁移和删除索引。回退后读到 1.0.0，作品散列不变。`visibleViews` 在撤除后仍只读旧副本，不改目录。

`artifact-views/index.json` 为 `{views:[{id,version,digest,default?}]}`，目录 `<id>/manifest.json` 的 `accepts` 为 `{schema,min,max}[]`，闭区间，`entry` 为同级 JS 文件名。digest 为模块 SHA-256。项目同时固定清单字节。`view-package.ts` 提供 parseViewIndex、parseViewManifest、validateViewPackage、matchViews。仅静态解析函数导出，不保证运行行为。`/views` 返回 views 和每个 projection 的 ids、selected，`/views/:viewId` 返回 JSON 中的 module，可传 viewDigest 防换版。

## B3

Darwin arm64 27.3.0，10 核，负载 8.25/6.83/5.33，Node 26.15.1，Playwright Chromium。`dist/app.js` SHA-256 `408e6525ce7c0c84cf6b498c0b803b44401111a47671a698c1cd482e6e78846b`。同一构建，服务端分别运行基准和候选。复验在空的临时基准目录执行：

```sh
npm run build
mkdir -p .scratch/base
git archive 044eb6f src test package.json web | tar -x -C .scratch/base
cp -R dist .scratch/base/
CHROME="$CHROME" node --test test/artifact-catalog.browser.ts
```

原始记录 [b3.jsonl](b3.jsonl)，复跑输出 `.scratch/b3.jsonl`。每侧每种模式 5 轮 × 20 次，轮内交替，fetch 到完整 JSON 解析，逐次核对结果。无失败。百包 39057 字节，旧版无该操作。下表为各轮第 19 顺位耗时的中位数，单位 ms。

|接口|冷基准|冷候选|热基准|热候选|
|---|---:|---:|---:|---:|
|report 82 B|1.9|2.7|4.9|2.7|
|tasks 10407 B|2.8|3.5|5.9|5.9|
|正文索引 223 B|2.0|1.9|3.6|3.8|
|百包|无|2.7|无|4.6|
|无投影|无|3.5|无|7.4|

百包冷 p95 为 1.2、4.3、2.7、2.8、1.5；热为 2.2、4.6、4.4、7.3、5.5，低于 100 ms。冷仅 fetch reload，热为 default，均读已安装目录，不含安装或系统冷启动。不据此宣称提速。

未全验。下一步补同目录双工作室、服务端扫描与请求计数、工具帮助字节及校验耗时、AR-01 累计对照和程序降版。未改 web，未做双端交互复看。目录变更会停用较早预览；仍需核对未改动索引时预览的留存要求。
