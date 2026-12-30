# #72 · Mac 工作台接入

**已完成 #72 工作台委派、SDK 接入、三副本隔离及失败验证。实机 12 + 1 + 9 = 22 项通过，0 跳过，类型检查通过。**

M4 macOS 27.3 APFS，`node --test test/macos-workspace.test.ts` 3/3：回环模型实际调用 read → bash → edit → bash → read，两次退出码 0，读到「起点」→「工具修改」→「工具修改+shell」，报告仅 message.txt 且有私库提交，原件未变。将历史目录占为文件、仅给测试服务指定不存在的浏览器目录，分别得到 APFS 存储失败、沙盒初始化失败；均无工具事件及模型请求。`node --test --test-name-pattern=开发保留暂存区 test/development.test.ts` 1/1，工作树、私有标记和暂存内容不变。

`node --test test/project.test.ts` 从「项目副本需要 Linux 隔离环境」转为 2/2 通过，0 跳过。`npm run check` 通过。独立干净工作树基线 `9adbcd8`（含 #69 `ee16086`），Darwin arm64、Node v26.15.1 和 `/usr/bin/sandbox-exec`。

按 #64 Testing Decisions 和 #72，在既有 `openWorkspace`、SDK 文件与命令工具、工作台委派及执行报告接口验证。仅用回环模型；未调用正式服务。

## 本机准备与复现

实机 macOS 27.3 (26C62)，`/System/Volumes/Data` 为 `/dev/disk3s5`，项目和数据在 APFS。安装 Command Line Tools（系统 Git、Python 3），将官方 Node v26.15.1 darwin-arm64 解包到专用目录并把其 bin 放在 PATH 首位。需 `/usr/bin/sandbox-exec` 和 [#69](macos-sandbox/69.md) 所述 Darwin 身份检查能力。外网探针需宿主可连 nodejs.org:443，仅供测试驱动做在线对照，不能将超时视为拒绝。独立工作树中运行：

```sh
node -p 'process.version + " " + process.arch + " " + process.execPath'
df -T apfs .
npm ci --ignore-scripts --no-audit --no-fund --offline # 已缓存锁文件依赖
npm run check
node --test --test-concurrency=2 test/macos-workspace.test.ts test/project.test.ts test/workspace-isolation.integration.ts test/apfs-storage.test.ts
node --test --test-name-pattern=开发保留暂存区 test/development.test.ts
node --test test/macos-network.integration.ts test/macos-sandbox.test.ts
```

## 接入后实测与红绿

- [同源验证](../../test/workspace-isolation.integration.ts)：先保存并关闭起点，修改宿主文件，再并发打开三个不同 Run。文件分别为 `A / B / source`，宿主为 `host`。A 差异 `asset,message,moved,old`，B 差异 `message,new,old`，C 树等于起点；二进制逐字节核对。收到 A 的命令输出即取消，B 并行写入成功。A 关闭后其 `pwd` 目录已不存在，B 仍可读。另跑存储组观测四个 clone ID 均为 `55528730`。
- 红：`node probe.cjs` 加载脚本时 `lstat '/private' EPERM`。绿：用沙盒固定的 `NODE_OPTIONS` 保留模块路径，不放开父目录。命令及其 Node 子进程结果相同：`["absent",[["EPERM","EPERM"],["EPERM","EPERM"],["EPERM","EPERM"],["EPERM","EPERM"]],"EPERM","EPERM"]`。依次为宿主变量、原项目/模拟凭据/相邻文件/实际私库 HEAD 的只读和读写打开、真实回环监听、宿主前后可连的 `104.16.213.131:443`。副本内创建四条外链后文件工具读写也均失败，目标字节不变。
- [失败注入](../../test/macos-workspace.test.ts)：复查发现改 `process.execPath` 只会阻止 keeper 启动，不能证明沙盒初始化失败。改由测试服务 preload 设置不存在的 `SWITCHBOARD_MAC_BROWSERS`，真实 keeper 运行 Seatbelt Node 探针后报告 `沙盒初始化失败`、`ENOENT` 和 `missing-browsers`，无工具事件、模型请求或新历史库。原生 Shell 另以非目录 cwd 验证 `ENOTDIR`。存储错误检查数据卷、历史目录是否正常；沙盒错误检查运行时、系统工具和 #69 探针，不回退宿主执行。仅可信存储层使用私有 Git 与每份独立索引，文件工具和命令都经 Seatbelt。
- #69 复跑 9/9：重新托管孙进程取消 86 ms、正常退出 108 ms，均 `atReturn=[] live=[]`。此组是沙盒回归，不等同于工作台异常退出回收。

范围：Mac 明确拒绝 MergeDraft；完整版本链、异常回收、离线 npm 及浏览器依次留给 #74、#78、#77、#81。未在 Windows 复跑。
