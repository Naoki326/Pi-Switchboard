---
status: accepted
---

# macOS 使用原生执行沙盒和 APFS 克隆

为让 Mac 用户无需运行 Linux 虚拟机就能在本机开发，Switchboard 选择为 macOS 单独实现原生执行沙盒，不通过虚拟机复用 Bubblewrap。代价是需要在 Mac 上独立实现和验证文件、进程及网络隔离。作出本决策时，具体的沙盒实现尚未选定。

在同一 APFS 卷上，从同一份已筛选的项目快照为每次执行克隆独立工作目录。未修改的数据块可以共享，减少并行分工的磁盘占用。克隆只负责存储，不能代替沙盒；隔离不可用时不得直接在宿主环境执行项目命令。

实施状态（#64）：Apple 芯片 Mac 已接入 Seatbelt（`sandbox-exec`）和同卷 APFS 克隆。验证范围见[跨平台目标](../roadmap.md#跨平台目标--macos)及[实机证据](../evidence/macos-delivery-82.md)。
