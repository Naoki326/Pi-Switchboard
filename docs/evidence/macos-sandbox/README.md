# #66 · macOS 原生文件与命令隔离实测

**结论：本机五项通过，未接入产品。** 根据 [ADR-0011](../../adr/0011-native-macos-workspaces.md)，本次只验证文件边界，不以副本位置或 APFS 克隆代替执行隔离。

## 环境与复现

Apple M4，arm64，macOS 27.3（26C62），Node v26.15.1 arm64，Apple Git 2.50.1。`df -T apfs . /private/tmp` 显示同一 Data 卷 `/dev/disk3s5`。准备系统 `/usr/bin/sandbox-exec`、`/bin/bash`、`/bin/cat` 和 Command Line Tools 的 `/usr/bin/git`，将原生 Node 放到 PATH。测试仅用 Node 内置模块；不需要模型、服务或项目依赖。

```sh
sw_vers
sysctl -n machdep.cpu.brand_string
node -p 'process.version+" "+process.arch'
node --test test/macos-sandbox.test.ts
```

[测试](../../../test/macos-sandbox.test.ts)自行创建并清理专用目录。宿主只准备、核对夹具（包含新建 Git 库和暂存测试文件）；所有副本文件操作与测试命令均经原生沙盒执行。非 macOS 跳过不算通过。

## 实测结果

```text
✔ 文件工具和原生命令交替编辑副本，原项目工作树与 Git 暂存区未变
✔ 命令、子进程与文件工具不能越界，子进程可运行只读工具且拿不到宿主凭据
✔ 初始化发现共享工具实际落在可写副本内时说明原因，预定命令不运行
✔ 可写副本根被替换成原项目链接时不能将原项目设为可写
✔ 沙盒启动时无法进入工作目录，保留系统原因且不在宿主重试
tests 5 / pass 5 / fail 0 / skipped 0
```

- 暂存 `staged` 后原文件改成 `local`，只复制工作树文件。文件工具读得 `local` 并写入 `工具`；命令读取后追加 `+shell`；工具读回 `工具+shell`。原文件仍为 `local`，`.git/index` 逐字节相同。
- 原项目、相邻副本、私有历史库和模拟宿主私有目录分别放独立标记。命令直接跨目录、子 shell 和文件工具经符号链接分别尝试读写，共 24 次拒绝，原标记逐一核对未变。实测错误示例 `cat: ../peer/marker: Operation not permitted`。共享脚本输出 `absent`（宿主测试变量为 `host-only`），覆盖脚本失败，内容未变。
- 初始化拒绝目录重叠、可写根链接；传入普通文件作为工作目录，真实启动失败并报告 `沙盒初始化失败：spawn ENOTDIR`。三种情况下预定的写入均未留下标记。

## 选择及限制

[macosSandbox(work, tools)](../../../src/macos-sandbox.ts) 接收调用方准备的独立副本和可信共享工具目录，返回 `read(path)`、`write(path, data)` 和 `command(script) → { code, text }`。调用方须控制父目录、保证副本独立且没有指向外部数据的硬链接。工作路径通过参数传入固定 Seatbelt 策略，不拼接策略源码。默认拒绝，仅给副本文件写入能力，工具与必要的系统运行库只读；环境从空白构造。初始化先在沙盒内执行固定探针，每次操作重新启动同一沙盒，无宿主执行分支。

只用默认拒绝时本机动态加载器启动中止；采用系统 `dyld-support.sb`，不引入更宽的 `system.sb`。`sandbox-exec` 已弃用，系统策略属私有接口，升级后须在目标版本重测。当前为短命令验证（5 秒超时），不证明完整进程树回收、网络与浏览器互通、Node 离线构建、APFS 克隆或 `openWorkspace` 端到端可用。产品入口和 Linux 路径未变。
