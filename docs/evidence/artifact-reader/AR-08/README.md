# AR-08 正文优先

实现已提交，尚未完成性能验收和用户复看。基准 `38dd3d6`，合入 `1764954` 后为 `52ea3b5`。实现 `7294d9d`，层级和浏览测试 `0845778`，合入 `3442046`、`1e4151d` 后，新旧导出接线 `d6268a1`。未合主干，现场验收按钮区域未改。

`useArtifact(runId, taskId, text, sealed, delivery)` 按窗格提供 `reading.sections`、`reading.assets`、`readSection(id)`、`readHints()` 和 `reload()`。`BodyHandle.locate(anchor)` 用契约中的 `Anchor`，只定位本版，未挂载区块先翻页。旧报告在本地按 AR-03 解释，不为每个 JSON 字段访问服务。旧 Markdown 保留整篇渲染和源行。封存作品按目录游标读取，区块和资源固定任务及摘要值。旧提要、原报告和核对资料位于正文之后。

## 实测

临时服务和 Chromium，设置 `CHROME` 与已核对的 `ARTIFACT_SAMPLES`。没有调用真实模型或运行作品代码。对照原型 `thumb/body.png`、`core/style.css` 和生产首屏，沿用工作台配色、对话框、目录与手机下拉，区块使用编号和分隔线。双窗视图切换不在本次范围。

- `npm run check`、`npm run build` 通过。
- `node --test test/artifact.test.ts test/artifact-legacy.test.ts test/artifact-read.integration.ts test/artifact-contract.test.ts` 通过 27 项。
- `node --test test/artifact.browser.ts test/artifact-images.browser.ts test/artifact-baseline.browser.ts` 首次 23 项通过，旧图片解码 1 项失败。`38dd3d6` 单跑同样失败。其余包含真实 #5、#6、两版 #8，1440、1360、390、320、844 横屏，原文、源行、命令、补丁、反馈、键盘回位与版本切换。截图仅在本地 `.scratch/artifact-reader/AR-01/real/` 和 `.scratch/screens/`。
- 合入旧图测试修复后，保留懒加载。`node --test test/artifact-images.browser.ts test/artifact-body.browser.ts test/artifact-download.integration.ts` 通过 3 项。新增用例在 1440、390、320 宽度读 `aa3caf94` 大厅图片和源码，核对首段顺序、目录失败、区块和图片重试、放大、下载字节、跨页搜索、嵌套 JSON、长行、Esc 焦点和新旧导出文件内容。

## B4 smoke

`node test/artifact-perf.ts --case B4 --ref 7294d9d --dataset T --smoke 1`。真实 #5，同一构建 A/A，Chromium 145.0.7632.6，10 核，开始负载 6.46。脚本校验服务构建、报告响应与连续两帧可命中的首段。每侧每条件仅 2 次，32 次均读到正文，390 和 1360 冷态触发相对波动阈值，退出 1。脚本 gzip 261832 B。原始耗时见 `smoke.json`，本地全日志 `.scratch/B4/`。不据此判断性能变化。

同命令改 `--ref d6268a1` 复测，32 次正文均命中，1440 冷态 A/A 波动，退出 1，gzip 261878 B。

待统筹跑正式 B4 对照、图片解码和脚本增量，未实测回退、真机及超大目录网络分页交互，未在最终提交重跑全部旧浏览用例。桌面、手机、退化路径均待用户复看。
