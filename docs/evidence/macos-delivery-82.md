# #82 Apple 芯片 Mac 项目交付

**已完成：同一工作从回环交办到重启后按旧版补充、指定验收，实机 1/1，0 跳过。** [原始交付 PNG](macos-delivery-82.png) 960×640，目检底栏「项目工作」选中，页面「独立工作」「登记项目」可读。首版及补充的工作台取图与首版私有提交 blob 字节相同，67207 字节，SHA256 `7d95ed550f3e26dd1ac255083f70849e4a71a285d235c039c42a84bad394cd51`。

**合计 13/13，失败 0、跳过 0。** 独立干净工作树基于 `d17d57d`，Apple M4 arm64、macOS 27.3 (26C62)，数据与临时克隆同卷 APFS `/dev/disk3s5`，Node v26.15.1、Apple Git 2.50.1。项目工具通过 `/usr/bin/sandbox-exec` 加载 Seatbelt；APFS 克隆只负责存储。没有使用 Windows、Linux VM、Docker 或宿主 Shell 直接执行项目命令。模型只连测试进程 127.0.0.1，未使用付费服务。

## 同一工作实测（2026-12-30，UTC）

[工作台 API 演练](../../test/macos-delivery.test.ts)用本仓 `web`、`src`、锁文件、构建清单及[浏览器探针](../../test/macos-preview.mjs)新建干净 Git 测试项目。临时工作台 Task 1「交付项目工作导航」，负责人北辰从 Run `d8c5b388-1aee-403e-8e32-8c4e8cffc309` 发起同轮分工，基准树 `5552f03113afe126545fee073ac43082aafe96e9`。最终复跑 6.37 秒。

| 动作 | Run | tree | 私有交付提交 |
| --- | --- | --- | --- |
| 青禾开发 | `37befc67-456b-456a-af61-bca44d2a6a0f` | `f213b2ccae7077605a7f21d5e973722e5deadb68` | 无 |
| 小林复核 | `894c503c-ee29-491a-a539-86cb2fa9ac33` | 无回传 | 无 |
| 北辰交回 A | `38e9be06-b85b-48bc-8eea-00bedf04c4b6` | `244d6e65cf38bdecc365bbaa076122d3554603e6` | `08cc79b98ea8343103fba06d4ca73a3defd079b9` |
| 另版 B | `9fbaf9e5-7ffd-4ec4-9a60-2a5dc20dc76e` | `da05215c5ea91af65c6dc8b639c5d480d467a9c0` | `ab0b754c75f8d2e086e6a106d728580a56e85df5` |
| 重启补充 C | `64e8e8ce-34b8-44d0-b7f3-c1212f810f83` | `2716a690d2ba928352f53631ff953c5f9a4b4165` | `c326ffc4718d2839024214350b54ac880e10c71d` |

1. 14:56:42.883–44.433 开发与 42.884–43.872 复核重叠。双方 `edit` 同一 `web/app.tsx` 导航；开发改为「项目工作」并删除 `obsolete`，复核仍见原文件、命令读回「复核实验」。负责人 44.434 接续，私库 A 的父树等于开发者树，差异只新增截图。相对基准 `A evidence/preview.png`、`D obsolete`、`M web/app.tsx`，无复核文案、依赖和 dist。
2. 负责人在同一沙盒命令 `npm run build && node test/macos-preview.mjs delivery`，退出 0，`dist/app.js` 775.8 kb。专用 Headless Shell 161.0.8219.4 单进程经 Playwright 路由和本副本 `page.sock` 读取刚构建的 HTML、JS、CSS。内层页面的 desk/mail 使用空测试数据，不连接宿主工作台。点击改后的链接，断言 `#desk` 与「独立工作」标题后截图；不是截图外层工作台。五个命令返回的副本路径在各自结束后均为 ENOENT。
3. B 改为「另一版导航」。工作台关闭后同一数据目录从 63524 端口重启到 63541；核实最新仍是 B，A 报告不变。按 A 的 `sourceRunId`、版本、项目与负责人变更号提交补充。C 读到原导航、截图且 `obsolete` 未复现；相对 A 仅 `A 说明.md`。B、C 的父提交均为 A。核对三条 `refs/deliveries` 的提交和树；重启后从 A、C 各自 `/api/runs/<id>/image?path=evidence/preview.png` 取图返回 200。按 C 的 Run 与树验收，工作与验收记录均命中。原项目 `main`、全部引用与索引字节不变，含忽略项的状态为空，无发布记录。

## 红绿与复现

- 业务链首次红：回环模型只提出问题，没有负责人接续。接入专用场景后，断言误把 Git 父树当成累计基准，改为独立核对接续父树和累计差异，不改变版本规则。
- `openWorkspace.command` 红：默认 `sleep 6` 报「沙盒命令超时（5 秒）」；绿：项目命令默认 120 秒，6 秒后输出 ready，显式 1 秒仍报 `timeout:1`，启动及文件探针仍为 5 秒。最终工作树在新沙盒用默认时限 `npm run check` **5293 ms，退出 0**。原先跳过的负责人复核答复、分轮委派开发均执行通过，保留原断言。
- 准备 Command Line Tools、[原生隔离前提](macos-workspace-72.md)、[官方 arm64 Node 与离线缓存](macos-node-77.md)、[专用浏览器 1260 和系统中文字体](macos-browser-81.md)。从可信独立工作树用同一 Node 启动测试，工作台继承专用目录。先按 #81 准备浏览器，勿在宿主直接运行预览脚本。

```sh
export PATH="/专用路径/node-v26.15.1-darwin-arm64/bin:$PATH"
export SWITCHBOARD_MAC_BROWSERS=/专用路径/browsers
npm ci --ignore-scripts --no-audit --no-fund --offline
bash scripts/prepare-macos-node.sh
SB82_IMAGE="$(mktemp -d)/delivery.png" node --test test/macos-delivery.test.ts
node --test --test-concurrency=2 --test-timeout=95000 test/development.test.ts test/macos-browser.test.ts test/macos-history.test.ts
```

后组 6+3+3，12/12（40.07 秒），含取消、浏览器隔离和重启历史。外层浏览器回归由主仓另跑，不计入以上结果。未验证 Intel Mac、多进程 Chromium 或真实模型决策。

同平台独立实测（非本次重新采样）：[APFS 原始读数](macos-apfs-70/raw.json)和[全拷贝对照](macos-apfs-70/README.md)，含基线和历史，四份各改 8 MiB 后克隆/全拷贝增量 853048/2425848 KiB；[创建者异常退出](macos-cleanup-78.md)后 114 ms 子进程消失、临时目录净增 0，另见[原生隔离](macos-sandbox/69.md)。
