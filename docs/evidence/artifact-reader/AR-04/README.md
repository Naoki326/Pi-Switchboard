# AR-04 封存所选资源

已验证 `163eb12` 的十图封存、移走副本后解码和重复采集。旧图片浏览器用例在基准 `edd8cd1` 和候选均报 `EncodingError`，未全验通过。独立 HTTP 检查确认同一树中已封存但不在旧交付清单内的图片仍返回 404。

`src/artifacts/assets.ts` 只使用宿主交给本次工作的 `Workspace.snapshot()`。按字面路径核对普通 Git 文件、长度和对象号。新对象先写入并刷新临时文件，读回核对 SHA-256 和类型，再以硬链接发布到 `artifacts/<taskId>/<digest>`。读取只认该工作下的对象，重新核对长度和散列。调用方须按交付选择本版 Asset，不接受请求直接指定散列或工作副本。未改旧路由、数据库、前端或主干。

## 验证

Node 26.15.1，Apple M4，10 核。工作树内设置 `TMPDIR="$PWD/.scratch"`，沿用隔离环境的 `CHROME` 和只读样本。用 `git archive edd8cd1 src test package.json web` 解到 `.scratch/base`，在两侧运行 `npm run build`。两侧 `app.js` 的 SHA-256 均为 `408e6525ce7c0c84cf6b498c0b803b44401111a47671a698c1cd482e6e78846b`，gzip 257366 字节，与 AR-01 一致。

```sh
npm run check
node --test test/artifact-assets.test.ts test/artifact-contract.test.ts
node --test test/artifact-assets.test.ts test/artifact-images.browser.ts test/versions.test.ts
node --test test/artifact-images.browser.ts
node --test test/artifact-assets.integration.ts
node test/artifact-assets-b2.ts
node test/artifact-service-perf.ts .scratch/base
```

静态检查、资源 4 项、契约 7 项、版本 5 项和大厅集成通过。覆盖链接、路径越界、缺失或改写对象、并发、伪装、超像素、过量压缩流和累计配额。`test/artifact-hall.ts` 核对 `aa3caf94bc5b01df546c2b2039785b0e140feb26` 的 13 份散列。真实隔离副本封存后关闭，移走项目和历史库，逐一比原字节。Chromium 解码五张 1360 × 860 和五张 390 × 844。另一工作同名不同内容无法取得第一份图。未执行作品代码。

旧 `test/artifact-images.browser.ts:69` 在候选两次、基准一次解码失败。临时追踪见图片 HTTP 200 后另一次解码失败，未认定根因。下一步单独复查旧图片加载时序。基准构建和旧路由可独立运行，回退只需撤下新模块和测试，不删除对象。未部署，未做生产回退。无新增交互，交互仍待用户复看。

## B2

[采集原始毫秒](b2.jsonl)。五轮，每轮二十对。冷为新工作目录，热为同工作重复采集，不清操作系统缓存。计时覆盖快照、读树、写入与校验。每次在计时外逐件读回比对原件，再核对目录、inode 和长度。每组十个引用，5986064 字节。200 次无失败，无重试，复采新增对象零。冷组每轮 p95 中位数 653.86 ms，范围 566.14 至 803.20。热组 608.57 ms，范围 474.90 至 656.04。均低于 2000 ms。另一次非计分探针计时 454.76 ms，其中 20 次 Git 文件查询和读取合计 262.71 ms。服务探针与采集并行，负载有波动。旧版没有此操作，不声称加速。

[原收尾事务毫秒](transactions.jsonl)。沿用 AR-01 的隔离服务、模拟提供者和 SQLite 预加载，逐次核对执行号。仅保留 B2 数据，timings 依次为获取写锁、持锁、总耗时。每轮新服务，基准和候选交替，五轮各二十次，无失败。连接冷、热分组沿用服务脚本，不代表清空数据库缓存。

| 连接和侧 | 总耗时 p95 中位数及范围 ms | 取锁 p95 中位数 ms |
|---|---|---|
| 冷 0 基准 | 0.343，0.315 至 0.494 | 0.0182 |
| 冷 1 候选 | 0.348，0.330 至 0.420 | 0.0175 |
| 热 0 基准 | 0.420，0.336 至 0.838 | 0.0173 |
| 热 1 候选 | 0.352，0.316 至 0.387 | 0.0182 |

旧收尾未接新采集，差异不足以判断性能变化。新引用事务、竞争写锁和工具至回执留给 AR-05、AR-07，不能拿旧收尾代替。

## 格式边界

预览仅接受受限静态 PNG，最多 1600 万像素，不支持交错、动画和压缩元数据。宽高来自原件，不扩展 v1 清单。没有可用的有界 WebP 解码器。NovelGame 的 WebP 原件按 `application/octet-stream` 封存供下载，预览须另带无损转码的 PNG，分别记录摘要值。文本使用 UTF-8，JSON 另做解析。未实测 NovelGame 原件。
