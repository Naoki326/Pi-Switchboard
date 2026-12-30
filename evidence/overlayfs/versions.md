# #73 保存与接续代码版本

Windows（Node.js 25.9.0、Git 2.53.0.windows.3）启动 WSL 2 Ubuntu，内核 `6.18.33.1-microsoft-standard-WSL2`，Bubblewrap 0.11.1，`/var/tmp` 为 ext4。原记录 7 个用例分组执行，全部通过。审查修复后加入只读检查点回归，下列 8 个用例均通过，未跳过；`npm run check` 通过。原生 Linux 已放开对应测试，未在原生 Linux 实测。

准备好项目的 Linux 隔离环境并安装依赖后，在仓库根目录复现：

```bash
node --test --test-name-pattern='本地起点和所选快照都在 OverlayFS|并行工作区的改名' test/workspace-contract.test.ts
node --test test/parallel-workspaces.test.ts
node --test test/development.test.ts
```

- [工作区](../../test/workspace-contract.test.ts)：本地和指定版本均实测为 `overlayfs`。三份副本关闭后重新检出其中一份，核对覆盖、新增、改名、删除、二进制字节及完整差异。递归列出私有 Git 树，只有预期的五个文件，包括未修改的 `.gitattributes`，没有删除标记或挂载元数据。
- [分工和复核](../../test/development.test.ts)：指定开发者成功后，复核人能写入并验证实验文件。负责人交付提交的父树等于开发者的快照，正式交付只含预期源码差异；私有交付引用只有负责人这一条。[并行调查](../../test/parallel-workspaces.test.ts)的实验不回传。首次原样交回中间成果时，提交相对于初始源码，不以自身为父树。
- **只读检查点中断**：用已有交付启动只读补充，`bash` 读到 `chosen` 后、模型给出最终回复前退出工作台。重启后重试，版本未变，未产生新的交付提交，私有 Git 的交付引用仍只有首版。
- **实际重启**：`工作台重启后补充非最新交付` 使用本地回环模型、临时 Git 项目和两个先后启动的工作台进程。首版删除 `README.md` 并写入 `chosen`；只读补充没有交付提交或引用；随后交付 `latest` 并新增 `later.txt`。正常关闭工作台、修改原项目后，以相同数据目录重启，指定首版补充。摘录实际读到 `chosen`，交付树只有 `excerpt.txt`、`src/start.ts`、`version.txt`，没有已删除文件、新版文件或宿主新增文件。新版和摘录版的父提交均为首版提交，原仓库引用、当前主分支、暂存内容和预期工作区修改保持不变。此用例不依赖预填的交付记录。
