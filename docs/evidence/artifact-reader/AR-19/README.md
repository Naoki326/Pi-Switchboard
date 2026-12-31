# AR-19 首次接手项目视图

基准 `7caec0b`，生产实现 `c6c13b0`，分支 `artifact/19`。工具、按需模板、lab 重放和本分支 B3 已验证。**未全验**。独立 Agent 演练、宿主离线命令和浏览器预览不在本次结果内。交互待用户复看。未部署、未访问生产数据、未调用真实模型或执行项目模块。

## 重放

临时服务和 lab 从空目录启动。首轮只收到工具说明。模拟提供者先取普通帮助，再从 `模板=` 解析项目文件和作品。通过 Pi `write` 在开发副本写入包。先在入口追加空格，收到散列错误。还原入口后用版本 2 的投影得到不匹配及修复提示。改回版本 1，返回的固定树与最终交付树相同，选中 `excerpt`。数据库未登记检查为外部动作。HTTP 读回原文与仅本次交付可见的预览目录，原项目仍为空。目录可发现不代表运行过预览。

交回清单为 `artifact-views/index.json` 和 `artifact-views/excerpt/` 下的 `main.js`、`manifest.json`、`sample.json`。模板来自宿主工具，不要求项目有宿主脚本。回退与撤除由目录回归核对，恢复旧包和索引不改作品。未做服务回退。

下列命令在本工作树执行。首次单跑 lab 误用 Node 22，缺少 `worker_threads.locks`，未启动服务。切换到指定环境 Node 26.15.1 后通过。类型检查、构建、16 项测试和两个探针通过。基准导出目录须为空。

```sh
npm run check
node --test test/artifact-onboarding.integration.ts test/artifact-view-help.test.ts test/artifact-catalog.integration.ts test/discovery.test.ts test/independent.test.ts test/artifact-author.integration.ts
npm run build
mkdir -p .scratch/base
git archive 7caec0b src test package.json web | tar -xf - -C .scratch/base
cp -R dist .scratch/base/
CHROME="$CHROME" node --test test/artifact-catalog.browser.ts
node --test test/artifact-onboarding-b3.mjs
```

## B3

Darwin arm64 27.3.0，10 核，Chrome for Testing 145.0.7632.6。浏览器和工具探针前负载分别为 11.60/15.83/13.72、10.85/15.23/13.57，有其他 Node 和浏览器任务。相同前端构建 `dist/app.js` SHA-256 `f30ad56580cbf268bfedb90820b6efde4740040b58bb2e711f011746132c5508`。各侧冷热分开，每轮 20 次取第 19 顺位，五轮取中位数。逐次交替，轮转起始侧。无失败或重试。只对照预算，不主张提速。

[工具原始记录](onboarding.jsonl)来自 `sample('first')` 单包和脚本内固定投影。两侧分别用实际 lab 首请求的 `messages` 与 `tools` 紧凑 JSON 计 UTF-8 字节。每侧首次测量一次，在同侧各行重列。12267 → 12655 B，增量 388 B 全在工具定义，未注入完整示例，低于 1024 B。普通帮助 1439 → 1525 B。

工具冷为新建工具组，热为复用。帮助计到取得全文，检查单独从 `execute` 到解析回执，逐次核对固定树、结构与匹配。每次从 Git 读小包并静态解析，不走已安装目录缓存。未清系统缓存，不含模型、启动成本或 CLI。

| 操作，ms | 基准冷 | 候选冷 | 基准热 | 候选热 |
|---|---:|---:|---:|---:|
| 帮助 | 0.353 | 0.228 | 0.258 | 0.190 |
| 固定树检查 | 不存在 | 92.480 | 不存在 | 93.525 |
| report 82 B | 2.1 | 2.0 | 2.1 | 1.8 |
| tasks 10407 B | 2.7 | 3.3 | 2.6 | 2.5 |
| 正文索引 223 B | 1.8 | 2.5 | 1.9 | 2.1 |
| 百包目录 39057 B | 2.3 | 2.5 | 2.0 | 2.5 |
| 无投影 118 B | 3.7 | 3.4 | 2.5 | 2.7 |

检查冷 p95 为 122.709、92.480、90.773、85.691、97.148 ms，热为 127.959、101.529、84.448、80.962、93.525 ms。服务端检查低于 500 ms，不能代替宿主离线命令耗时。

[浏览器原始记录](b3.jsonl)用 `catalogFixture` 的百包和无投影夹具，从 fetch 到完整 JSON 解析。冷用 reload，热用 default，核对 HTTP 状态、内容和字节数。未另录逐请求服务日志、性能轨迹或 AR-01 累计差异。没有可同时超过 15% 且增加 30 ms 的可比操作。

下一步由独立分支核对离线命令、宽窄隔离预览与耗时。另由没有前序对话的项目 Agent 只按公开帮助开发新包和升级，记录独立变更清单。lab 是固定步骤回放，不替代该验证。
