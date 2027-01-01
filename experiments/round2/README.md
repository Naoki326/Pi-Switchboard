# 复验第二轮架构原型

目标是从真实交付材料一路查到发送时的原件，再让执行失联，核对谁还可以继续。**可丢弃实验，不是工作台功能。** 选型与缺口见[第二轮报告](../../docs/design/architecture-validation-round2.md)。以下命令在仓库根目录执行。

## 先看保存的作品

用 Node.js 22.22 或 26.15 运行下列命令。不需要 Pi、浏览器驱动、FFmpeg 或模型。

```sh
node experiments/round2/open.mjs
```

用支持 WebM VP9 的 Chromium 打开命令打印的本地 HTML。页面内含两份原片、截图原件和 CSV。它不联系工作台。

1. 在初剪的转场中点，把「拖入对话」标签和右侧第二行拖入虚线框。点击「发送『这里呢』并切版」。对照消息里的版本和行号与新页面。播放后不选内容再发送，可看隐式引用。
2. 点击「Pi 工具指回」下的两个按钮。它们重放[保存的回信](evidence/rpc.json)，不会为新的选择生成回答。核对 R1 第 15 帧、视口 390 和高亮的第 621 行。
3. 点击画面下方的两个制作输入，分别查看原图。移除视图后再点回信。原片和原表仍在，不再承诺定位。刷新页面重置。

## 重跑整条链

实测环境为 macOS arm64、APFS、`sandbox-exec`、FFmpeg 8.1.2 带 libvpx-vp9、本机 Pi 适配版 pstack、已有的离线 Node.js 26.15.1 工具缓存和 Chromium headless shell 1260。工作台的 Node 缓存必须包含与根目录锁文件摘要匹配的依赖。可用 `NODE_HOME`、`PSTACK_DIR`、`SWITCHBOARD_MAC_BROWSERS` 指定这些目录，默认值见 [replay.sh](replay.sh)。不使用正式工作库、项目目录中的登录态或付费提供方。不要用未核实的第三方工具包替代本地副本。

```sh
# 仅首次需要。联网取指定版本的 Bun 和方法锁定的 commander，写入 .scratch/r2-bun
bash experiments/round2/prepare.sh
# 此后离线运行。没有 Bun、离线缓存或沙盒就停止
bash experiments/round2/replay.sh
```

取首行 `output` 指向的新目录。脚本复制工具包，运行结束清除本轮临时执行目录。输出留在 `.scratch`，不覆盖 [evidence](evidence/)。故障注入只终止本轮新建的协调进程。运行成功表示观察到了指定机制，不表示所有候选通过。核对以下材料。

| 材料 | 复核内容 |
| --- | --- |
| [workflow.md](workflow.md)、[decisions.tsv](evidence/decisions.tsv) | 原始判据和改变判断的观察 |
| [run.log](evidence/run.log) | 实际入口、原包测试失败、助手终止原因、死亡点、迟到写者、服务端接收顺序。预期出现 `1 fail`、`SIGKILL`、`aborted`、`error` 和 HTTP 429 |
| [SDK](evidence/sdk.json)、[RPC](evidence/rpc.json) | 拖放、切版之后的状态、播放时取得的帧、被读取的依据和回指。播放时的确切帧可能浮动 |
| [初剪](evidence/R1.json)、[重剪](evidence/R2.json) | 构建实参、输入摘要、最终解码帧和输入影响范围。重跑会新建样本，WebM 容器摘要不保证跨运行相同 |
| [修复前](evidence/rpc-before.csv)、[修复后](evidence/rpc-result.csv) | 实验用导出程序的实际文件。对照原 CSV 第一行和所有第二列为 390 的行。不是产品故障 |
| [load.json](evidence/load.json) | 每次到达、结束、在途计数、取消对照、限流与巡视。时间戳取本机时钟，不代表线上服务指标 |

[drive.mjs](drive.mjs) 指定工具调用，[adapter.mjs](adapter.mjs) 在原生 Pi 中接收固定响应。[story.mjs](story.mjs) 核对文件和所见，[handover.mjs](handover.mjs) 跨进程接续。[crash.mjs](crash.mjs) 另杀正在运行的协调者。[load.mjs](load.mjs) 做固定负载对照。三段共用同轮产物，未运行一套常驻业务服务。
