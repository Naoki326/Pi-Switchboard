# AR-10 双向定位

实现 `718cb44`，现场和压力脚本 `edadc8e`，基准 `788a37d`。**未通过整体验收。** 桌面首层冷、热各轮 p95 中位数均在 500 ms 内，但相对基准分别增加 81 和 31 ms，均超过 15% 且增加超过 30 ms。冷基准展开本身超 150 ms。负载波动很大，不推断因果，不豁免门槛。手机压力未齐。用户尚未复看。

## 复验

运行环境 Node 26.15.1、Chromium 145.0.7632.6。预置 CHROME 和 ARTIFACT_SAMPLES。基准构建后在隔离树内复制 dist 到 .scratch/base，再构建候选。未启动 B4。首次用系统 Node 22 跑测试因缺 worker_threads.locks 失败，切到指定环境重跑。

```sh
npm run check
node --test test/mindmap.test.ts test/artifact.test.ts test/artifact-legacy.test.ts
npm run build
node --test --test-name-pattern='独立成果阅读' test/artifact.browser.ts
node --test test/artifact-map.browser.ts
node test/artifact-map-b5.ts
WIDTH=390 node test/artifact-map-b5.ts
node test/artifact-map-locate.ts
```

类型检查和构建通过，单元 24 项、既有浏览 3 项通过。新浏览实测 1440×960、1360×900、390×844、320×568、844×390 全部通过。临时 SQLite 服务加载 AR-01 `test/artifact-baseline.ts` 核对的 #5，L84 由冻结输入独立取值。节点回原行、目录重新展开并选中、原件散列、平移分支、缩放按钮、全屏与返回、复制内容、引用往返和失效提示、主副独立切换和内嵌图已核实。只放行本服务 GET。原型 thumb/map.png 对照生产构建 `.scratch/map/` 桌面及手机截图，保留目录和图工具，沿用工作台配色及节点说明卡。手机为触控模拟。未提交私有材料。

## B5

见 [各轮结果](B5.md) 和 [原始记录](B5.jsonl)。A 为基准，B 为候选，脚本 SHA-256 分别为 `d1edf075d0e77f3083850c336acb2f104be000f1f4a70332767454840c6ee9dd`、`698c3d973656e5a10f1fdcfeaf46fb0e12671f5f2b400a697a282bbff7f3aed0`。gzip 261833、262662 字节，AR-01 为 257366。两千节点输入 `964bca16883e08ff866219fb69aa084c661a26771c151775658cc0cb574ffc60`。每轮交替两构建各 20 次，每行数组依次为点击至主分支和展开键命中、展开至目标子节点命中，单位 ms，及滚动高度 px。冷为重建阅览器，热为同窗重开图，非清系统缓存。取第 19 项。10 核，负载从 18 上升至 42，多个 Node 和 Chromium 同跑。到期停止，未完整轮不计通过。首轮脚本先跑完桌面冷再跑热，手机重跑按轮交错冷热。首进手机有一轮孤立 A，另存 unpaired.jsonl，不混入重跑。定位组为 #5 同窗切图至命中及前往正文至 L84 命中；前两次探针未等首次布局，找不到操作，修正后重新采集。

下一步在低负载下补测手机、目录与同版切换，采集耗时轨迹复核相对超限。另补真实项目包卸载前后、双指、软键盘、回退演练及用户复看。本次仅无包，未测卸载。大于 32 节的封存作品无作者图时仅按目录建树。不部署、不推送。
