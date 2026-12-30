# #81 · Mac 原生沙盒网页与中文截图

**实机已完成页面交互、中文截图和快照复取。** Apple M4 macOS 27.3 (26C62)、APFS、Node v26.15.1、Playwright Core 1.66.1、Headless Shell 1260（Mach-O arm64，实跑 161.0.8219.4）。打开 [540×260 原始 PNG](macos-browser-81.png) 目检「工作台 · 网页验证」「已完成交互」清晰无缺字。副本内 `evidence/preview.png` 是唯一变更，关闭后按该版本重开，读取字节完全一致。

实机红→绿：缺 CHROME；多进程报 `bootstrap_check_in org.chromium.Chromium.MachPortRendezvousServer.<pid>: Permission denied (1100)`。不开放 Mach 服务，使用单进程、进程内 GPU、明确子程序路径和临时浏览器资料，整个命令仍由 Seatbelt 隔离。真实宿主 TCP 有阳性对照，浏览器未挂路由时访问宿主、测试网段和宿主标记均失败，Node 连接宿主、192.0.2.1:443、邻居 page.sock 均 EPERM。取消后页面及 CDP 浏览器 PID 27312、27313 均 ESRCH，邻居可重新交互。最终实机 3/3、0 跳过（8.31 秒）。回环工作台用例先红（没有交付提交），接入后取得私有交付提交，按 `/api/runs/<id>/image?path=evidence/preview.png` 返回 200，PNG SHA256 与副本、仓库证据相同。没有验证多进程 Chromium。

## #82 复用

按 [#77](macos-node-77.md) 准备 arm64 Node 与离线包。确认 `/System/Library/Fonts/STHeiti Medium.ttc` 和 Light 存在，缺少时恢复系统字体。准备阶段使用可信独立绝对目录：

```sh
export SWITCHBOARD_MAC_BROWSERS=/专用目录/browsers
PLAYWRIGHT_BROWSERS_PATH="$SWITCHBOARD_MAC_BROWSERS" node node_modules/playwright-core/cli.js install --only-shell chromium
node --test test/macos-browser.test.ts
```

同一变量启动工作台；仅在 `Workspace.command` 内执行 `node test/macos-preview.mjs`，不要在宿主直接运行。替换 HTTP handler 即可复用，限定虚拟 origin 经相对 page.sock 取页面。只开放 1260 arm64 包只读，不开放用户缓存。截图 SHA256 `61fa5e31d305ae2f5e38c398f25047633fd09cf947e64648cd76c29df887bace`。

验收边界：从工作台 `openWorkspace` 启动页面与浏览器，用 `command` 交互，`readFile` 回读截图，快照按相对路径重开。以真实服务、相邻副本和停止后的实际进程状态核对隔离；不在宿主执行页面或浏览器。
