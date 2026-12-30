# #64 审查复测（Apple M4，macOS 27.3 arm64，APFS，Node 26.15.1）

已核对基线 `c8a0f2c`、独立干净 worktree 和 `/usr/bin/sandbox-exec`。按 #64 Testing Decisions 从 APFS 副本实际字节、openWorkspace 返回值与回收结果、回环工作台报告验证；仅本轮实际通过的复测列在下方，不代替最终集成回归。

**本轮结果**：`npm run check` 通过。`node --test --test-concurrency=3 test/macos-cleanup.test.ts test/macos-workspace.test.ts test/apfs-storage.test.ts test/macos-sandbox.test.ts` 23/23，无跳过；随后新增 `--test-name-pattern=并行初始化失败` 1/1，已存版本与新库同时初始化失败后仅保留原库，重新读取和快照一致。创建者 SIGKILL 后 113 ms，两个进程均消失、临时占用为零。

- Mac 回环委派原请求没有网页验证入口，现提供 CHROME、单进程 Headless Shell 与 page.sock；请求断言已通过。默认 TMPDIR 下 `node --test --test-name-pattern=升级旧代码交付 test/after-accept.test.ts` 从「原代码版本不属于当前项目」转为 1/1；仅规范化两处默认夹具根目录，不改显式路径或业务检查。
- 判断项：Mac 开库参数共用元组，keeper 保留固定分派并增加穷尽检查。已复用 APFS clone ID 查询、私有 Git 交付引用断言与宿主 TCP 在线对照，实机定向 5/5、类型检查通过；#70 沙盒重放 raw.json 通过，缺少内核标识的 first.json 仍按预期被拒绝，未重新采集容量。未处理既有 workbench 失败，未跑全套、未触及正式服务。

- #74 `node --test test/apfs-storage.test.ts` 6/6。红：CRLF 与 `$Id$` 重开从 13 字节变为 54；绿：基线、编辑、forkHistory 三次重开逐字节及快照一致，四份 clone ID 均为 56093654。已被旧库转码丢失的字节无法恢复。
- #72/#78 `node --test test/macos-workspace.test.ts` 3/3，原生 ENOTDIR 另过 1/1。红：旧注入只报 keeper 退出；实际缺浏览器时遗留一个 UUID 目录。绿：报 ENOENT 与缺失路径，工具、请求及新库均为零。
- #78 `node --test --test-name-pattern='身份扫描|同源取消' test/macos-cleanup.test.ts` 3/3。通过测试 preload 在真实写入者启动后令宿主 Python 扫描抛 ETIMEDOUT。红：单次故障等到自行过期，持续故障被 AbortError 掩盖。绿：单次故障整例 866 ms，返回时两 PID 均消失；同源取消 ticks 1→7→7，临时占用 3→2→0。持续故障明确报告回收未确认；系统持续不能证明身份时不能保证结束存活进程，不盲杀，测试仅等限时写入者自行退出，不计为成功回收。
- #67 `node --test --test-name-pattern=XDG test/apfs-storage.test.ts` 1/1。红：默认 XDG 忽略的 `new` 进入副本。绿：分别验证默认路径与 `~/my excludes`，工作区仅见未忽略的新文件和已跟踪的实际修改；暂存不变，命令 HOME 指向副本且未继承 Git/XDG 设置。
