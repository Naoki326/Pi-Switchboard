# 原生 Pi 在 Windows 和 Linux 上的接入记录

本次测试用 Windows Node 25.9.0 和 Ubuntu WSL 2（Linux Node 25.9.0、Bubblewrap 0.11.1）。分别从 Windows 和 Linux 启动过工作台。两者使用同一台机器的 Linux 内核，不是两套独立的实机证据。本轮未在 macOS 复测。

## 准备与复跑

Windows 在项目根目录用 Git Bash，按 [开发副本说明](../../README.md)准备 Ubuntu WSL 2。`bash scripts/prepare-development.sh` 需要在 **Switchboard 仓库**运行：它预置 Linux Node，并按工作台自己的 `package-lock.json` 摘要安装依赖。锁文件变更后重新准备。Linux 工作台使用本仓库的本机依赖。两者都需要能建立用户和 PID 命名空间的 Bubblewrap、支持 Landlock 的内核与 `setpriv`。浏览器接手另需 `bash scripts/prepare-browser.sh`。所有安装在派发前完成。

```sh
unset NODE_OPTIONS
node --test test/pi-rpc.test.ts test/pi-trial.test.ts test/outbound.test.ts
node --test test/pi-wsl.test.ts test/extension-isolate.test.ts
node --test test/team-method-handoff.test.ts test/team-browser-handoff.test.ts
```

在 Linux 侧另运行 `node --test test/pi-isolate.test.ts test/pi-method-box.test.ts test/pi-codemode.test.ts test/mail-native.test.ts`。平台不适用的用例会跳过，不能把跳过算作通过。

- **进程**：Windows 只负责启动 WSL 通道，两个守护分别管理 Pi 和扩展。强制结束临时宿主前，在 Linux `/proc` 确认本次工作目录中存在进程；结束后复查进程和目录均消失。Linux 另测主动取消、断流、脱离进程组的扩展子进程与关闭失败。Windows 私信按次冷启动，不在两个系统间传递备用箱的单调时钟期限。
- **文件**：独立 home 和工作目录，方法包在派发时固定，脚本不能直接执行。扩展选择后替换入口或相邻依赖被拒绝。跨重启接手仍读原包；离线 Chrome 下载的 CSV 可由父分支按原件取回。此分工用可控回环模型验证，不是自主委派证据。
- **网络**：扩展离线，Pi 通过固定桥把请求交给工作台。模型凭据在宿主解析，不传入 WSL；回环重定向不转发，丢弃慢重定向正文后同源请求仍可继续。已发送但无法确认结束的请求仍按未知处理。

## 真实模型与模拟回环的区别

下面的命令创建独立临时工作台并**实际调用本机 Pi 已配置的模型，可能计费**，不属于默认测试。它不修改正式数据或 Pi 配置。只有实验进程启用 `SWITCHBOARD_LAB=1` 且精确选中 `SWITCHBOARD_LAB_MODEL=提供方/模型` 时才能调用指定模型。当前只支持 `openai-completions` 的 `http://127.0.0.1:端口/…/v1` 入口，仍由宿主管理代理和请求账本。回环地址不证明上游离线或免费。不要在正式工作台设置实验变量。

```sh
node experiments/pi-live.ts codebuddy glm-5.3-flash
```

Windows 实测私信：随机样本漏 284、重复 378；回答两个编号均匹配，HTTP 200，账本 `finished`，返回用量 2,093 tokens。这不是账单。

## 订单样本

[实物核对步骤](../../experiments/order-export/README.md)使用两个视口，12 份下载文件和 32 份旧接口结果。原版 A 的 44 项中有 8 项不匹配。真实 GLM 首轮在隔离工作副本中只改了 `orders.js`，未正式提交。按执行快照 `c879e5cb2f09a2e7ae6314f07cb8e6bbd79052ce` 取出三文件，审阅差异后用带沙盒的 Chrome 采集。`orders.js` 的 SHA-256 为 `2d31012086e341e555b5bd6585e1a0220e94fe39c6163c48dece87c766131f2e`。独立查询发现 44 项仍有 2 项不符：两个视口的 B7 均为 100 行，原表应为 421 行。反馈差异后从 A 复测，限定时间内未交回正式版本。

这两轮使用同一模型，角色绑定未核实，未观测到自主委派。

另作一次对照：不加载 pstack，从同一 A 直接派给 GLM，明确反馈上轮截断问题。执行快照 `853d9360c029ed7681be91751d7b702e7325c9a6` 只改了 `orders.js`。核验者在工作台之外按同样步骤取件，44 项差异为零，1360 和 390 两个视口的 B7 均为 421 行且逐行相符。下列摘要对应这次实采，不是工作台的提交回执。

- `orders.js` SHA-256：`95bdf9be3073d60f040eca94957678dadc24d971d7e2d4f246e432978b4abf62`
- 采集清单 SHA-256：`073eb0ad0a7a591b42beea38568183051ba43e6f49f05d3b3f46e2c97f1bc7e8`

三次订单实验都到时停止，均未产生正式提交。临时账本分别有 100、14、12 次请求已结束，各另有一次已发送而未核实远端终态。无后续重投。不能据此认定 pstack 自主分工、异构复核或第三阶段整体验收通过。未发布订单项目。
