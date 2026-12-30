# #64 审查复测（Apple M4，macOS 27.3 arm64，APFS，Node 26.15.1）

已核对基线 `c8a0f2c`、独立干净 worktree 和 `/usr/bin/sandbox-exec`。按 #64 Testing Decisions 从 APFS 副本实际字节、openWorkspace 返回值与回收结果、回环工作台报告验证；仅本轮实际通过的复测列在下方，不代替最终集成回归。

- #74 `node --test test/apfs-storage.test.ts` 6/6。红：CRLF 与 `$Id$` 重开从 13 字节变为 54；绿：基线、编辑、forkHistory 三次重开逐字节及快照一致，四份 clone ID 均为 56093654。已被旧库转码丢失的字节无法恢复。
