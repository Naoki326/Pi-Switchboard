# AR-15 项目视图目录

补验基准 `d184247`。已有结果确认百包目录冷热 p95 均低于 100 ms，撤除和回退不改变作品散列。以下补验不重跑已有百包数据。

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

## 补验 `9dd3454`，分支 `artifact/15-check`

两台临时服务用各自的 SQLite 和 lab，在同一项目开发。甲从 1.0.0 换到 2.0.0 后，乙仍读 1.0.0，直到乙从项目重新起步。甲的另一项目同名同版本不同字节未串用。逐次核对模块字节和作品散列。lab 在开发副本改索引后，预览仅原交付可见。修前另一工作启动就丢失该预览，断言得到 undefined。修后同目录内容保留预览，实际换代才清除。

Chromium 145.0.7632.6，构建 SHA-256 `5a1d448b89340266abeca5f30ffee90cbb2654dd35da9641de08a2adfa8891c0`。服务和 macOS 工作区进程计 Git ls-files、ls-tree。项目执行分别 1、5 次，独立工作均 0。主动查目录各命中服务一次，分别返回 2、0 包。清零后从工作页打开阅览器到正文可见，两侧各 8 请求含 1 次 report，浏览器插件请求、服务 views 请求及两类 Git 计数均 0。初版探针未覆盖工作区子进程且订错通道，正例拦下后更正。

### 工具 B3

Node 26.15.1，10 核，修前负载 6.13/14.28/11.47，修后 10.28/14.06/11.56。各与 `044eb6f` 工具交替，5 轮各 20 次。冷为新建工具，热为复用，不清系统缓存。lab 首次回复前调用 execute 到取得文本，核两包 ID 和 SQLite 暂存散列，不含模型。首次探针遇 SQLite 锁失败，设置 5 秒忙等待后两组各 400 条无失败。提示片段 219 B 不变，帮助 1270 至 1556 B。每轮 p95 中位数及范围，ms，原始值见 [修前](help-before.jsonl) 和 [修后](help.jsonl)。

|操作|旧工具|候选|
|---|---|---|
|冷帮助|0.061 (0.048~0.073)|0.155 (0.141~0.248)|
|热帮助|0.005 (0.005~0.008)|0.122 (0.114~0.143)|
|冷校验暂存|0.715 (0.646~0.804)|0.718 (0.694~0.897)|
|热校验暂存|0.744 (0.679~0.836)|0.701 (0.675~0.758)|

修前帮助重复读 Git，冷热 123.764、129.883 ms，超过相对门槛。按项目、路径、历史根和树完全一致才复用已校验目录，项目执行 ls-tree 从 10 降至 5。旧树回读仍走 Git，未测其耗时。

```sh
npm run check
node --test --test-timeout=95000 test/artifact-{studios,catalog,author,read}.integration.ts
npm run build
CHROME="$CHROME" node --test --test-timeout=65000 test/artifact-requests.browser.ts
mkdir -p .scratch/pre
git archive 044eb6f src package.json | tar -x -C .scratch/pre
node --test --test-timeout=105000 test/artifact-help-bench.mjs
```

静态检查、11 项集成、浏览器和工具探针通过。未全验。AR-01 累计对照、程序降版及双端复看未做。未跑 B4，未部署。
