# AR-17 通用画布

已完成独立组件、纯校验器及双场景验证。B5 连续两帧超过 150 ms，未通过。双端交互和退化路径待用户复看。没有合入、推送或部署。

基准 `163eb12`，含 AR-02 `0178175` 和 AR-04。实现 `d1d8be2`。未接入宿主入口，`dist/app.js` SHA-256 `408e6525ce7c0c84cf6b498c0b803b44401111a47671a698c1cd482e6e78846b`，Node gzip 256956 字节，AR-01 记录 257366 字节。无存储变更。回退可移除本次新增文件，未做实际回退演练。

## 验证

设置 `CHROME` 指向 Chromium，`ARTIFACT_ARCHIVE` 指向只读的 `samples/archive.json`。未提供后者会跳过真实参考图。原型档案 SHA-256 `d96d6874b31f7b6a36512c75ed27686f70f98ac76b415b284dc9d94af19ff02f`。只提取同场参考图，按内容散列核对。大厅材料由 `test/artifact-hall.ts` 核实 `aa3caf94` 的清单，使用第三组双端 PNG 和源码文本。两种材料使用不同的临时回环服务和浏览器。未执行作品、访问生产库或调用模型。

```sh
npm run check
npm run build
node --test test/view-surface.test.ts test/artifact-assets.test.ts test/artifact-contract.test.ts
node --test test/view-surface.test.ts test/view-surface.browser.ts
node test/view-surface-b5.ts 320
node test/view-surface-b5.ts 1440 390 1360
```

计时初跑命令为 `node test/view-surface-b5.ts`，随后用 `node test/view-surface-b5.ts --other-widths` 并行补测三宽。提交前将临时参数改为上面的宽度列表，`node test/view-surface-b5.ts --smoke 320 390 1360 1440` 核实入口，短跑不计入样本。

类型检查和构建通过。单元组 12/12，含浏览器组 4/4，均无跳过。1440×960、390×844、320×568、1360×844 核实选格、键盘和焦点、可信 nativeEvent、范围输入、双图解码、缩放、触控横竖屏、缺图、长行、5001 行定位和翻页。移出视区后图像元素全部卸载，返回重新解码。未测浏览器实际回收显存。截图只在工作树 `.scratch/AR-17/{frames,pair,fallback}-<宽>.png`。

`validateTree(tree, assetIds)` 在 `web/views/nodes.ts` 导出。节点用唯一 `key` 和 `kind`，超出 32 层、2048 个节点及表格单元合计或 256 KiB 拒绝。`button` 发送 select，整数 `range` 发送 input，`code` 的 `startLine` 和 `line` 是从 1 开始的绝对行号，行号按钮发送 select 和行号。`image` 仅接收本版 `assetId` 和 `alt`，URL 由宿主提供。参考 WebP 在隔离服务中可解码，AR-04 只把 WebP 作为附件。接入前须另备可预览的封存格式，不能据此认定正式链可用。

## B5

[原始样本](b5.jsonl)和[各轮 p95](results.md)。Apple M4，10 核，Node 26.15.1，Chromium 145.0.7632.6。每种宽度、缓存状态和操作各 5 轮，每轮 20 次。冷组禁 HTTP 缓存且每次重载，热组每轮重载后同页操作。每轮先测原导图展开再测画布。基准无画布，`MindMapView` 和依赖与基准无差异，只作邻近参照，不算相对变化。未测原目录跳转、同版切换。

计时从命中检查后的 DOM click 开始，到连续两次动画帧确认目标文字、选中态、零滚动偏移与中心命中。画布每次更新根和 299 个按钮，核对末项及数量；导图核对 `0.1.1`。不含页面初始化、Worker 和网络。记录中 1600 次目标均命中，无错误。首个串行进程取 320 组，其他三宽用并发页面补齐，逐轮在各自页面交替。原串行进程在重复测量 390 热组时触发 180 秒到期清理，非零退出。320 两组此前已齐，其他宽度取独立补测。串行重复测量不混入，保留本机日志。复跑命令按宽度选择，非独占机器，部分轮次与其他验证重叠。

画布各组 p95 中位数首次命中 93.7 至 140.5 ms，连续两帧 187.9 至 203.8 ms。两帧间隔中位数 32.2 至 82.1 ms，旧导图也有较长帧间隔。不能据此归因渲染器或声明性能改善。下一步在空闲设备逐宽复测并采集浏览器轨迹，区分主线程、绘制和调度等待。未做手机真机、软键盘、宿主返回及跨窗测试。
