# #76 · WSL 2 上的并行工作区磁盘实测

同一快照打开 4 份、各覆写 4 KiB 后，ext4 卷可用空间减少量：**全量复制 537,055,232 B，OverlayFS 134,352,896 B**。后者已含临时只读基线。两者相差 402,702,336 B，其中按本次分配块可归属的差额是 402,583,552 B。没有按逻辑文件大小或预设节省比例判定。

[通过的原始记录](storage-wsl2.json) · [采集脚本](storage.mjs) · [离线检查](check-storage.mjs) · [受干扰、未通过的记录](storage-noisy.json)

## 环境和负载

- 2026-12-30 14:42:40 UTC，产品代码 `6e71ec363879fb292370ed459f8795fa65ed208e`。Windows 10.0.26200.10253，WSL 2.7.8.0，Ubuntu 26.04 LTS，Linux 6.18.33.1-microsoft-standard-WSL2 x86_64，Bubblewrap 0.11.1，Git 2.53.0，Node 25.9.0。Windows 启动 WSL 内的 Linux Node；这不是原生 Linux 验收（#80 未验证）。
- 项目、历史和临时数据均在 `/var/tmp`，`findmnt` 确认 `/dev/sdd` ext4，块长 4,096 B。未用 tmpfs `/tmp`、Windows 目录大小或 VHDX 文件大小测量。
- 固定项目：4,096 B 的 `index.html` 引用 `asset.bin`。用 SHAKE256 从固定字符串 `switchboard #76` 生成 134,217,728 B 静态资源，gzip 级别 1 后 134,258,711 B。只在内存中压缩。种子由真实 `openWorkspace` 导入并 `snapshot()`，树为 `c739325fc832082cefd24df4bf982455e1ca435d`。关闭种子，释放其临时基线，再做两组冷启动。
- 全量组：每份用独立空目录和 Git 索引，调用 `checkoutRevision`，由 `git read-tree --reset -u` 从同一私有树逐份解出真实文件，不克隆、不链接。OverlayFS 组：逐份 `openWorkspace(..., revision)`，通过工作区命令实测 `stat -f -c %T .` 为 `overlayfs`。对照的 `ext2/ext3` 是 GNU `stat` 对 ext 系列的名称，卷类型以 `findmnt` 为准。
- 同一流程：先开 1 份，保持打开，再同时开 3 份；4 份同时存续，各覆写一次原有 `index.html`，写入不同版本号、各 4,096 B，合计 16,384 B。每份写前、全部写后都检查两个文件的 SHA-256；两组相同序号写入结果一致，大文件和原项目不变。没有构建（产物 **0 B**），没有另存改写后的快照。只改小文件的结果不能外推到大文件局部改写：首次写已有大文件可能触发整文件 copy-up。

## 分阶段原始读数（B）

每次只对本次文件、目录做 `fsync`。卷可用量为 Linux `statfs.bavail × bsize`，卷增量为**本段起点可用量减当前可用量**。另在私有挂载命名空间将本次新建的空目录绑定到 `/var/tmp`，只统计其下实际分配的 `st_blocks × 512`，包括目录、索引、工作层等。`assetTreeBytes` 是含该静态资源的临时顶层目录分配量，是临时合计的子集；不按目录名猜测归属。命名空间隔离目录，不隔离卷计数器。

### 共同准备阶段（不算作任一组的单份）

| 阶段 | 卷可用 | 相对准备前卷增量 | 持久历史分配 | 临时分配 |
|---|---:|---:|---:|---:|
| 已放入项目、准备前 | 1,013,920,780,288 | 0 | 0 | 0 |
| 种子快照已保存、尚未关闭 | 1,013,652,103,168 | 268,677,120 | 134,422,528 | 134,262,784 |
| 种子关闭、固定起点就绪 | 1,013,786,365,952 | 134,414,336 | 134,422,528 | 0 |

原项目另占 134,230,016 B。准备后两组共用同一份持久历史，期间分配不变。下表从各组实际开始时重新读卷，两组都没有预先保留的临时副本。OverlayFS 的临时下层在首开时才展开，不把它从总增量中扣除。

### 两组从固定快照开始

| 组、阶段 | 卷可用 | 本组卷增量 | 临时分配合计 | 其中含大文件的目录 | 大文件份数 |
|---|---:|---:|---:|---:|---:|
| 全量 · 开始 | 1,013,786,365,952 | 0 | 0 | 0 | 0 |
| 全量 · 单份 | 1,013,652,193,280 | 134,172,672 | 134,234,112 | 134,234,112 | 1 |
| 全量 · 四份 | 1,013,249,363,968 | 537,001,984 | 536,936,448 | 536,936,448 | 4 |
| 全量 · 改写后 | 1,013,249,310,720 | 537,055,232 | 536,936,448 | 536,936,448 | 4 |
| 全量 · 全关 | 1,013,786,243,072 | 122,880 | 0 | 0 | 0 |
| OverlayFS · 开始 | 1,013,786,243,072 | 0 | 0 | 0 | 0 |
| OverlayFS · 单份 | 1,013,652,004,864 | 134,238,208 | 134,262,784 | 134,238,208 | 1 |
| OverlayFS · 四份 | 1,013,651,906,560 | 134,336,512 | 134,336,512 | 134,238,208 | 1 |
| OverlayFS · 改写后 | 1,013,651,890,176 | 134,352,896 | 134,352,896 | 134,238,208 | 1 |
| OverlayFS · 全关 | 1,013,786,243,072 | 0 | 0 | 0 | 0 |

- 从 1 到 4 份，全量卷新增 **402,829,312 B**，OverlayFS 新增 **98,304 B**。全量有 4 个独立 inode，各 262,144 个 512 B 块、链接数 1；OverlayFS 从单份到改写后始终是同一个资源 inode。四份改写让 OverlayFS 再增 16,384 B。若连共同历史一起算，改写后归属分配合计分别为 671,358,976 和 268,775,424 B（不含原项目）。
- 全关后本次临时分配均归零，留下原项目和持久历史。全量全关时的卷差 122,880 B 不在本次目录内；脚本最后丢弃测试项目和历史，`discarded` 对 `empty` 仍差 16,384 B。共享卷上其他写入、释放及文件系统元数据都可能造成差额，不把它扣除或归给某个并行任务。
- **干扰样本未通过**：另一次全量从 1 到 4 份实际分配增加 402,702,336 B，但卷只增 402,628,608 B，低于三份资源的 402,653,184 B，检查器拒绝该轮。上表使用随后完整复跑的单轮记录，没有跨轮拼接。若需要精确归因，可在卷空闲时复测。

## 复跑

需要支持 OverlayFS 的 Linux 内核、ext4 `/var/tmp`、可创建私有挂载命名空间的 `unshare`、`mount`、`findmnt`、GNU coreutils、Git、Bash、支持 `--overlay` 的 `/usr/bin/bwrap` 和产品既有 `/var/lib/pi-switchboard/runtime/bin/node`（Node ≥25.9）。仓库置于 `/var/tmp` 之外；脚本无需 npm 安装、模型或正式服务。只用新建的随机测试目录，正常和异常返回时由父进程移除；不要清理其他工作区。

Windows Git Bash，在仓库根目录执行：

```bash
unset NODE_OPTIONS
mkdir -p .scratch
script=$(MSYS_NO_PATHCONV=1 wsl.exe -d Ubuntu --cd / --exec wslpath -a "$(pwd -W)/evidence/overlayfs/storage.mjs")
MSYS_NO_PATHCONV=1 wsl.exe -d Ubuntu --cd / --exec /var/lib/pi-switchboard/runtime/bin/node "$script" > .scratch/storage.json &&
  node evidence/overlayfs/check-storage.mjs .scratch/storage.json
```

原生 Linux，在仓库根目录直接执行（同一脚本，无 WSL 依赖）：

```bash
unset NODE_OPTIONS
mkdir -p .scratch
node evidence/overlayfs/storage.mjs > .scratch/storage.json &&
  node evidence/overlayfs/check-storage.mjs .scratch/storage.json
```

仅复核本次记录：`node evidence/overlayfs/check-storage.mjs evidence/overlayfs/storage-wsl2.json`。采集器也会在输出 JSON 后运行检查，须以退出码 0 为准。检查失败时保留该轮记录，排除干扰后从准备阶段完整复跑。
