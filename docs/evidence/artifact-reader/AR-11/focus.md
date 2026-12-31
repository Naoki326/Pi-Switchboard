# 对读焦点与活动订阅

基准 `1af2f2b`，新增复现 `0a05d8b`。关闭副窗时原按钮从 DOM 移除，四宽实际焦点均为工作台 body，不是重新打开副窗的按钮。保留同一个开关按钮，随开闭状态改变名称和动作。

`npm run check && npm run build && node --test --test-concurrency=1 test/artifact-{focus,panes}.browser.ts`，实测 10/10 通过，零跳过。另见私有 `stack/.scratch/focus-{red,green}.log` 与 `stack/.scratch/focus/{390,1440,320,1360}-compare.png`。Node 26.15.1，Chromium 145.0.7632.6。本机模拟键盘、触控及视口变化，不代替真机验证。

- 390×844、320×568、1440×960、1360×960 各 20 次打开双窗，各半在副窗仍开或先关副窗后用 Escape 退出。核对 Tab 在模态框内、开关副窗的焦点、退出后回原按钮。窄屏首轮切换横向再转回。
- 在真实应用记录导图画布 ResizeObserver 和 wheel 注册量，每次打开相对初始增加 1/1，关闭后恢复 0/0。此项只证明上述两类订阅，插件清退另见 AR-16 和 AR-18。
- 原组件行为测试同时核对真稿两版、同版定位、滚动和返回入口。切窗耗时由 B5 独立验证，交互待复看。
