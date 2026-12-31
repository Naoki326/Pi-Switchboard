# AR-16：WebKit 26 的隔离视图兼容性

## 从实际失败到修复

macOS 本机另有 WebKit 2248。仓库的 Playwright 1.66.1 直接连此旧引擎，创建页面报 `Protocol error (Console.enable): 'Console' domain was not found`。临时工作树单独用本机 npm 离线缓存的 1.58.2 匹配该引擎，不改任何项目依赖。它是 Playwright WebKit 26.0，不是 iOS Safari。

对照 `a24ef0e`：摘要、双窗、四宽双稿意见和读取重试等 11 项通过，但同宿主首次打开软件视图始终退回正文。隔离诊断先收到 Worker 的 ready，随后 mount 抛出 TypeError，Worker 关闭。此引擎的 `typeof Symbol.dispose` 是 `undefined`，而 quickjs-wasi 在定义句柄类时就需要该键。仅对宿主正文或加载后的虚拟机补键都太晚。

在 Chromium 145 给测试专用 Worker 提供缺少此键的 Symbol 环境，保持 iframe、VM、实际交付和消息校验不变。红测 `8149df5` 在“可操作”按钮等待处超时。修复 `3e6e72c` 只在固定 Worker 入口、加载依赖之前初始化缺失的键。原生存在时不改；不改宿主全局、插件上下文、CSP、同源限制、虚拟机限额或消息协议。新回归验证实际挂载、可信触摸选择、关闭和实例退出。

## 复验

- `artifact/webkit`：`npm run check && npm run build && node --test --test-name-pattern='缺少 Symbol' test/view-lifecycle.browser.ts`，1/1。真实 WebKit 对应同宿主旅程通过四宽、两个原窗升级、触屏选择、回信和撤包。最后 `offline: true` 的 file: 打开失败，故该次整轮**不通过**。
- 对照实验：禁用网络的 WebKit 上，连仅含标题、单个 p 标签的本地空白文件也在 `page.goto` 报内部错误。空白文件、原导出件分别启用和禁用 JavaScript，四组相同。启用加载并拦截所有 HTTP(S) 时四组均正常。因此另跑同宿主旅程，五份本地导出全程禁脚本且阻断所有 HTTP(S)，每份网络请求数为零，逐件散列一致。整条补充旅程成功，不能替代 WebKit 的严格断网开文件试验。
- 汇总 `3ad2cfb` 的 `artifact/validated`：`npm run check && npm run build` 后串行 `node --test --test-concurrency=1 test/{view-isolation,view-lifecycle,view-retry}.browser.ts test/check-artifact-view.integration.ts`，11 项通过。再跑 `npm run e2e:artifact:journey`，3 项通过，含 Chromium 真正 offline + JavaScript 禁用、五份原件、107 个附件引用及备份降版再升级。新旧 Worker 原始体积 894494 → 894583 B；不属于正文首屏。最终 Worker SHA-256 `9d71ba8c5a933a3f9c6c959e28686c63d2b9025012149419bce7bb01d828fb52`。

实验位于 `webkit/.scratch/`，对照与诊断 `check.log`、`web-trial.log`、`wk-diagnose.log`、`dispose-red.log`、`dispose-green.log`、`wk-file.log` 和 `wk-blocked.log`；临时适配及合成文件在 `compat/`。正式 Chromium 与汇总构建在 `validated/.scratch/fingerprint-current.log`。没有向 CI 增加本机路径依赖。
