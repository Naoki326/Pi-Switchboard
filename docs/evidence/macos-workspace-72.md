# #72 · Mac 工作台接入

已完成工作台委派及 SDK 接入。M4 macOS 27.3 APFS，`node --test test/macos-workspace.test.ts` 3/3：回环模型实际调用 read → bash → edit → bash → read，两次退出码 0，读到「起点」→「工具修改」→「工具修改+shell」，报告仅 message.txt 且有私库提交，原件未变。将历史目录占为文件、让测试服务的运行时路径失效，分别得到 APFS 存储失败、沙盒初始化失败；均无工具事件及模型请求。`node --test --test-name-pattern=开发保留暂存区 test/development.test.ts` 1/1，工作树、私有标记和暂存内容不变。

`node --test test/project.test.ts` 从「项目副本需要 Linux 隔离环境」转为 2/2 通过，0 跳过。`npm run check` 通过。独立干净工作树基线 `9adbcd8`（含 #69 `ee16086`），Darwin arm64、Node v26.15.1 和 `/usr/bin/sandbox-exec`。

按 #64 Testing Decisions 和 #72，在既有 `openWorkspace`、SDK 文件与命令工具、工作台委派及执行报告接口验证：独立编辑、同源并行、隔离、停止和启动失败。仅用回环模型。
