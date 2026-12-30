# #78 · macOS 并行执行与异常回收

**已完成 #78。Mac 实机专项 6 项、工作台回归 3 项、同源三份回归 1 项，10/10 通过、0 跳过；`npm run check` 通过。**

已实测创建者 SIGKILL：红，1516 ms 后 12259 / 12262 仍活跃、临时目录 +2；绿，114 ms 后 13671 / 13674 均消失、临时目录 +0，同起点重开成功。进行中 close：红，返回时 11460 / 11463 均存活；增加按句柄中止和等待后，95 ms 返回时 11827 / 11830 均消失。

已核对独立工作树基线 `46f0b97`，Apple M4、macOS 27.3 (26C62)、arm64、Node v26.15.1、APFS `/dev/disk3s5`。`sandbox-exec` 加载 dyld-support 的最小探针输出 sandbox；仅证明机制可用，未代替下列行为验收。

按 #64 / #78，以 `openWorkspace` 为边界，观察命令输出、夹具子进程、实际写入、临时占用、外链目标及快照重开。异常退出仅针对测试创建者，其他进程只读核对夹具 PID，不以超时自退当回收。

## 复现与末轮结果

按 [#72 本机准备](macos-workspace-72.md) 在独立工作树使用官方 Node 26.15.1 arm64、系统 Git/Python 和 `/usr/bin/sandbox-exec`。安装锁文件依赖后：

```sh
npm run check
node --test --test-concurrency=2 --test-name-pattern='创建中|初始化保存|非零退出|命令进行中|创建者被|同源取消|同源三份|工作台委派' test/macos-cleanup.test.ts test/workspace-isolation.integration.ts test/macos-workspace.test.ts
```

- 不存在的树检出失败，数据目录恢复到持久项集合；同起点重开 `cat source` 得 start，正常关闭后 `pwd` 路径 ENOENT。另在回环工作台夹具用 SQLite 触发器拒绝初始保存：红，数据目录还剩两份标记；绿，工作台仍运行时为零份，项目原件保留。
- 退出码 23：19099、19102 均消失；进行中双重 close：19185、19193 在返回时均消失（133 ms）；创建者自发 SIGKILL：19352、19356 消失，142 ms 时临时目录增量 0，早于写入者 3500 ms 自退。重开成功。
- 取消：19677、19682 消失，写入字节 1 → 8 → 8；临时目录 3 → 2 → 0，外链指向的项目文件仍为 start。另一份并行命令返回 saved，继续读、写、执行和保存，全部关闭后重新读取快照并核对夹具私库提交 `9f20df84651adff7776bcf75fb50e3ab54588963` 中 result 为 ok。

同一工作台的 Mac 副本共用独立 keeper 和 APFS 基线；按打开句柄跟踪操作，IPC 断开后中止命令、等在途操作结束再释放。只由原 Seatbelt 同沙盒监督器回收执行成员，不用宿主 PID 批杀。未测试 keeper 本身同时被杀、整机断电或未保存编辑恢复；目录增量不是物理块测量。未访问正式服务或付费模型。
