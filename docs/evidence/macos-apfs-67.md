# #67 · APFS 可写副本实机记录

依据 [ADR-0011](../adr/0011-native-macos-workspaces.md)。仅验证存储，不把克隆当成执行隔离。未接通 `openWorkspace` 的 Mac 命令路径，未执行样例项目的程序、脚本或构建。

## 环境与复现

2026-12-30 UTC，Apple M4 arm64，macOS 27.3 (26C62)，`/dev/disk3s5`（APFS，挂载于 `/System/Volumes/Data`），Node v26.15.1，Apple Git 2.50.1，Command Line Tools `/usr/bin/python3` 3.9.6。测试使用系统临时目录里的真实 Git 项目，结束后清除。仓库根目录运行：

```sh
sw_vers
sysctl -n machdep.cpu.brand_string
/bin/df -T apfs .
node --test test/apfs-storage.test.ts
node node_modules/typescript/bin/tsc --noEmit
```

实测 5 通过、0 跳过、0 失败；类型检查通过。按公开入口逐项红绿：

| 首次失败 | 通过后核对 |
| --- | --- |
| 存储模块不存在 | 实际内容 `dirty`、暂存 `staged`、未忽略新文件；排除被跟踪的 `.env.local`、忽略项和 Git 元数据。 |
| 接续时读到了已改动的宿主树 | 同一版本三份并发，分别增改删、改名并写不同二进制；逐份核对差异和原始内容。关闭一份，另一份仍可保存；全部关闭，临时项消失。移除原项目后同时恢复两份改动版本与基线。 |
| 缺少单独的基线准备入口 | 三份并发加后开一份，独立查询相同 64 KiB 随机文件的 `getattrlist(2)` / `ATTR_CMNEXT_CLONEID`，实测 `55482755, 55482755, 55482755, 55482755`。该编号随复现变化。 |
| 存储路径缺失仅返回裸 ENOENT | 错误包含 APFS 存储上下文和原因；拒绝非法标识、错误树及不匹配的基准，不破坏在用副本。 |
| 跟踪文件可执行位丢失 | 识别 `ls-files --stage` 头部，保留可执行位和文件名内的制表符。 |

## 接入 [src/apfs-storage.ts](../../src/apfs-storage.ts)

- #70：`prepareApfsStorage(dir, id, project)` 只准备基线，返回 `{revision, close}`。持有它，分别测量准备前后和打开副本后的卷用量；传 `revision` 打开各份，最后关闭准备句柄和所有副本。私有历史持久保存，不能算作未回收的临时副本。
- #72：`openApfsStorage(dir, runId, project, prior?)` 返回 `{work, base, snapshot, close}`。`dir` 是已有的私有数据目录，ID 为 UUID。`work` 仅供受信任的隔离适配层使用；先停止使用者，再 `await close()`。无 `prior` 才筛选当前项目；指定版本走 `historyPath` / `checkoutRevision`，每份独立索引，`snapshot()` 复用 `snapshotRevision`。
- 同一进程按私有历史路径和树共用准备中的 Promise 和基线，最后一份引用释放时移除。源和目标在同一 APFS 数据目录下创建，不从原项目直接克隆。Node 的强制克隆探针在本机返回 `ENOSYS`，故用隔离模式 Python `-I -S` 调用系统 `clonefile(2)`，失败不退回普通复制。Python 仅作系统调用桥接，不是执行沙盒。

未实测原项目跨卷、强制制造内核克隆故障、异常退出回收、跨进程共享或实际卷空间节省量；上述克隆标识不是 #70 的容量对照。未验证命令、子进程或网络隔离。
