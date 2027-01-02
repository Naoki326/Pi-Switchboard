# Windows 原生执行记录

目标是同一套工作台在 Windows 上从准备运行时到提交项目版本都不用 WSL。生产入口不探测也不启动 Linux 子系统。测试机已有 WSL，未改动其状态；按修订后的验收范围不要求另一台未安装 WSL 的机器。以下不是所有平台或全部仓库测试的通过声明。

## 安装与复现

实测 Windows x64 10.0.26200、NTFS、Node 25.9.0、Git for Windows、UCRT64 g++ 15.2。按 [README](../../README.md) 准备工具和 Windows Chrome Headless Shell。移开原型工具目录后，实际重新编译启动器，使用 npm 缓存从锁文件安装了 38 个命令依赖包和 302 个项目依赖包，并准备了本机 Chromium 151.0.7922.10。未给系统安装的 Node、浏览器或盘根增加访问权。

```bash
node --test --test-concurrency=1 test/windows-workspace.test.ts test/workspace-contract.test.ts test/team-browser-handoff.test.ts
node --test --test-concurrency=1 test/pi-method-box.test.ts test/pi-tools.test.ts test/pi-codemode.test.ts
```

以下两个入口会实际调用已有 Pi 配置中的 `codebuddy/glm-5.3-flash`，产生模型费用。不要把凭据写进仓库。

```bash
node experiments/windows-live.ts
node experiments/windows-project.ts
```

## 实际模型与交付

- 普通试单从随机订单找出漏单 114448、重复 127966，1 次 HTTP 200。私聊找出漏单 213453、重复 222042，重启后另一次回答核对原批号，两次各 1 次 HTTP 200。
- 两项并行独立工作均正式提交。普通工作 `52089c9c-7be8-4f74-9d1c-7309a5e16cef` 及指定 reconcile 的 `00e58391-1d31-4906-a65a-283021e147fd` 各有 2 次 HTTP 200，账本分别为 4789、5488 tokens。
- 另行验证完整 pstack 包的 62 个技能、711 个文件及修订 `a6809ffd984c17f1bd7c59db3fc0ed411c7cfe5c013f2659176401bab9889885`。手动入口加载，实际读取 worker，模型从手册回答 PR 正文最多 40 行。这不代表逐一执行过所有技能。
- 装箱项目中，负责人派发、开发者修复、负责人接续分别有 3、5、7 次 HTTP 200。三次运行均成功，Pi 守护 PID 分别为 40552、20856、78184。起点 `49e96fdfb5476ed8aa93756dee6f0fc7db12bf21`，开发者把向下取整改为 `Math.ceil(pieces / capacity)`，负责人从 `a046ff89e2e2051b67db194ddc26dd1a00f6665a` 接续。构建及浏览器命令退出码为 0，之后才有 submit_delivery。网页测试以零件数为零、整箱、非整箱三种输入实际点击链接，核对页面、三个不同的随机标记和下载文件。末例为 82424 件、每箱 84 件、982 箱。
- 正式提交 ID `4390af95-a58e-47ec-aecb-cade13ed4519`。临时历史库的交付提交 `ebb61fe16b887a319658f5bef9ba39cc2c80cfab`，树 `b99b2bbdf2618ff9f74d42c3de9be7a2a945e385`。CSV 的 SHA-256 为 `5aa2617ba9e3e5a5df213a957cb879bd2703b405867b293a53729c4e13d55281`。脚本从 Git 核对引用、父版本、文件内容、构建摘要和下载摘要，原项目逐字节不变。临时工作台已清理，导出文件在本机 `.scratch/windows-project/2b8ae7c7-2b07-4e21-ac7b-4b83a7bb1209/`，不是本仓库的提交。
- 初次项目实跑完成了提交，但取证脚本要求模型逐字使用同一条复合命令，无法通过。上面记录的是改为核对成功命令、先后顺序和文件摘要后独立通过的那次，不把两次拼接。其后为本仓库的显式相对依赖导入调整了箱内依赖位置，真实账单来自调整前。

## 进程与隔离

本次项目以 50 ms 间隔采样 Windows 后代，未观察到 wsl.exe。服务 PID 13416，负责人最后一次使用 pi-keeper.ts 78184、sb-launch.exe 73024、sb-node.exe 67052（原生 CLI，RPC 模式）。同一服务的开发守护 40804 启动 sb-launch.exe 60424；命令解释器 58576 的两个 Node 子进程为 build.mjs 36904 和 browser.mjs 16340。后者创建 Chromium 29780，采到其子进程 44344、28336、71720。采样会漏掉短命进程，不能单独证明隔离。

启动器在创建进程时绑定 Job、限制继承句柄、检查成员资格，终止剩余后代并核对活动进程数归零。Pi 模型桥与启动器控制管道分开。每个开发副本使用独立身份和 NTFS 文件；命令期间才接入工具依赖，私有历史库和索引不在副本内。测试实测邻箱、源项目、私有凭据、历史库和回环服务不可访问；只读工具不能以读写模式打开；取消运行和排队命令后没有迟到写入；强杀测试工作台后，脱离进程组的写者也被回收。方法包换源后原会话和重开分支仍读原修订，箱内改写及替换被拒。

这台机器的 NTFS 卷不支持块克隆（错误 50），因此不复刻 Linux OverlayFS。Git Bash 的 MSYS 初始化不能在该 AppContainer 内创建全局对象，实际采用 just-bash 和 Windows 进程，不提供宿主回退。应用容器没有网络能力，未配置回环豁免。不能把回环拒绝测试解释成证明所有 Windows 系统对象都不可见。Chromium 测试依赖外层 AppContainer 和 Job，不主张有额外的浏览器内层隔离。命名管道适配覆盖异步 spawn、execFile、Node 隔离测试和 Playwright；不保证任意同步管道、fork IPC 或全部 Bash 语义。复合命令的输出可能缓冲至结束。

## 留存的对照数据

五对同机独立试单，旧版为 `5b53a06` 且 WSL 已热。只列原有采样，不据此调优。计时从试单入口到首次请求发出，旧版中位数 1268 ms（1244–1335），原生版 1880 ms（1868–1964）。总耗时中位数 3367 / 3996 ms，包含模型波动。Windows 后代工作集峰值中位数 47.86 / 224.16 MiB；旧版另有 Linux 进程 198.65 MiB。不同系统的工作集含共享页，不能直接相加或等同整机内存。

原生开发样本含 1342 个工作文件、每份 43,774,799 字节，准备工具目录 735,969,955 字节。全量回归同时运行时，两轮从同一树恢复并各执行一次 Node 写读验证，单箱 3807、3763 ms，双箱并行总时长 4511、4738 ms。未取得同口径的旧项目磁盘及并行数据，不声称相对加速。
