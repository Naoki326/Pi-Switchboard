# #70 · APFS 并行副本卷占用

**已完成：四份各改写 8 MiB 后，克隆比完整复制少占 1,572,800 KiB（约 1.50 GiB）。** 两组均计入临时基线与私有历史，分别增加 **853,048 / 2,425,848 KiB**。从一份到四份，仅增加 **40 / 1,204,252 KiB**。三份新增克隆没有各自再占一份 384 MiB 静态资源。两轮均完成清理。只验证 [#67 存储入口](../../../src/apfs-storage.ts)，不证明产品命令隔离或上线。

## 实机与对照

2026-12-30 UTC，Apple M4 arm64，macOS 27.3 (26C62)，`/System/Volumes/Data`，APFS `/dev/disk3s5`，Node v26.15.1，Apple Git 2.50.1，CLT Python 3.9.6。依据 [ADR-0011](../../adr/0011-native-macos-workspaces.md)。

- [采集脚本](../../../test/measure-apfs.mjs)在新的临时目录里用 SHAKE256 固定输入生成难压缩的 3 × 128 MiB 静态资源和 2 × 4 MiB 可编辑文件。项目合计 392 MiB；两轮 Git 树 `0db7ebcd17236d189125af4882ed1dec4c944d70`。只用生成的数据，未运行样本项目命令，构建产物 **0**。
- `prepareApfsStorage` 准备一次并持续持有，克隆组用 `openApfsStorage` 打开该版本；对照组从同内容未变的样本逐文件 `readFile` 到内存再 `writeFile(wx, flush)` 到新文件，不用 `cp`、复制 API 或硬链接。对照不额外建私有索引。串行测两组，各先开 1 份、再并发开 3 份，保持 4 份同时存在。逐份覆盖 a、b，各份内容不同、组间逐字节一致。核对同设备、文件清单、改写前后及原项目 SHA-256。
- 改写前独立查询 `getattrlist(2)` 的 `ATTR_CMNEXT_CLONEID`。例如 `atlas.bin` 原文件 55486648，四份克隆均为 55486700，四份对照为 55486810、55486819、55486818、55486820。五个文件逐一验证；再用实际卷增量交叉核对，而非仅凭标识或逻辑大小。

## 原始读数与核算

[第二轮 raw.json](raw.json) 含每阶段 UTC、5 行原始 `df -k -T apfs`、中位数、环境、哈希和内核标识。Seatbelt 内 `statfs` 的块数被粗粒度取整，故由外部系统 `df` 只读观测临时目录所在卷，经单向管道输入；沙盒内按设备核对，每阶段等至少 7 条新读数取最后 5 条的 **Used** 中位数（KiB），不拿容器共享 Available 或 `du` 作结论。下面为相对各组 Before 的差值：

| 阶段 | 克隆 KiB | 完整复制 KiB |
|---|---:|---:|
| Before 绝对读数 |617208880|617208936|
| One |28|401356|
| Many（四份）|68|1605608|
| Edit1 |9244|1606624|
| Edit2 |18480|1607656|
| Edit3 |27660|1608696|
| Edit4 |36916|1609700|
| Edited（复核后）|36936|1609736|
| Closed（仍持有基线）|52|-44|

- 空目录 615991412 → 样本 616392780 → 准备后 617208892。共同准备成本 **816112**。释放最后基线后 616807476，删私有历史后 616392768；故历史约 **414708**，临时基线按差额约 **401404**（直接释放时下降 401416）。只在本试验里删除自建历史。剔除历史后含基线及修改约 **438340 / 2011140**。即便对照完全不计基线，克隆也更小。
- 总量 = `prepared − source + Edited − Before`。改写本身 `Edited − Many` 为 **36868 / 4128**：克隆写入需分离共享块，独立文件改写不必再分配整份。卷统计包含元数据、延迟回收、同卷其他活动，不把差值精确归因给文件。移除样本后 615991388，相对空目录 **−24**。阶段峰值相对空目录约 **2.70 GiB**，两轮不重叠。采集结果稍后才写出；外层临时目录和 CLT 缓存也已删除。
- [首轮 first.json](first.json) 相同负载，853132 / 2426032 KiB，关闭并删样本后净 +1108 KiB。此时临时副本、历史与样本目录均已删除，卷上其余变化无法精确归属；不是已证实的副本残留。首轮未采集内核标识，不作该项通过依据。

## 复现与红绿

仓库根目录，Bash，原生 Node 26.15.1 独立安装目录已在 PATH，需有 CLT、`sandbox-exec` 和至少 5 GiB 可用空间。以下外层只创建和清理自己的目录、启动隔离、观测卷并收取 JSON；没有沙盒不要执行。只读代码和工具、只写临时目录、默认拒绝网络。[策略](measure.sb)仅用于此存储实验。

```bash
set -e
N=$(cd "$(dirname "$(command -v node)")/.." && pwd -P)
D=$(mktemp -d /private/tmp/sb70.XXXXXX)
trap 'rm -rf "$D"' EXIT
E=docs/evidence/macos-apfs-70
isolated() {
  env -i HOME="$D" TMPDIR="$D" PATH="$N/bin:/usr/bin:/bin" GIT_CONFIG_NOSYSTEM=1 \
    /usr/bin/sandbox-exec -D NODE="$N" -D TEMP="$D" -D CODE="$PWD" \
    -D PARENT="$(dirname "$PWD")" -D GRAND="$(dirname "$(dirname "$PWD")")" \
    -f "$E/measure.sb" node test/apfs-space.mjs "$@"
}
isolated "$E/raw.json"  # 只重算已提交结果
(for i in {1..800}; do /bin/df -k -T apfs "$D" || break; sleep 0.05; done) | isolated
cp -n "$D/raw.json" ./apfs-70-reproduction.json
```

[验收脚本](../../../test/apfs-space.mjs)为显式运行的硬件测试，不随常规测试分配大文件。第一步先见 `ERR_MODULE_NOT_FOUND`，实现后首轮容量测试通过（采样间隔参数 0.07 秒）。第二步首轮数据在新增对照验证下报 `no kernel clone IDs for the two groups`，加入内核查询后第二轮实测及 JSON 重放均退出 0。无跳过，不用预设节省百分比。宿主只运行系统观察工具，不在宿主运行测试或项目命令。
