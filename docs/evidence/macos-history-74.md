# #74 · Mac 私有历史与指定版本接续

**已完成 #74：Mac 实机 21 项通过、0 跳过，类型检查通过。** [真实回环交付](../../test/macos-history.test.ts) 3/3。关闭临时副本并重启后，工作台可查看旧差异、从非最新交付补注并验收；只补说明不再制造空提交。原项目 `main`、全部引用、暂存区索引字节和工作文件未被工作台改动。

| 实测 Run | Git tree | 私有提交 |
|---|---|---|
| 选定 5524ff07-95ac-4f00-8cc1-63a9d9dcf722 | `f9e29d2f4633f8897f5be9d7f182d52740af3ffb` | `0209853c1e072ecd413973606e3b8f5e6a095799` |
| 后交 8c35c3f4-25b1-45fd-9a38-28422398d2ed | `329e556c8c866b721c9ebe31ceabfe96cd1aeabf` | `461cfeb4af34f4e6b54ebc4cc0d766a762b8790c` |
| 重启补注 7eebafca-3080-4713-9017-41f9d5ed3ae9 | `528773ca55617d6b4caef8f88bb9fc910a4d3ba8` | `77322e03c61e1d85147c305f86d14f763edf0642` |

- 后交和补注的父提交都是 `0209853c`。沙盒返回的每个 `pwd` 在 Run 结束后均为 ENOENT；工作台从 60421 端口关闭后用同一数据目录在 60427 启动。重启后报告与原差异一致：`title` 从工作树 `dirty` 变为 `chosen`（暂存为 `staged`），`added=new`，`old` 改名 `renamed=move`，删除 `obsolete`，`asset` 从 `0080` 改为 `00ff41`，含 Git binary patch。补注读取这些字节，`old/obsolete` 均不存在，没有后交的 `later.txt` 或宿主后加的 `host.txt`，相对选定树仅 `A note.txt`。
- 红 → 绿：临时源回收后 `git --git-dir=… for-each-ref` 报 `fatal: Invalid path … No such file or directory`，改用裸库初始化，不再把种子路径写进 `core.worktree`。随后只补说明仍生成 `873455b3…`；保存相同树时沿用先前提交作为接续依据，Run 不新增 `deliveryCommit` 或交付引用。再次编辑的父提交仍为原交付。

- 红 → 绿：同轮指定开发者写 `result=developer`，调查者在自己的副本写 `result=experiment`，负责人实际读到 `developer`。两名成员均无正式提交，调查无回传。负责人原样交回开发快照时，最初提交与父提交的差异为空。改为未提交快照首次原样交付时以基准树作起点，实测仅一条交付引用，提交内容为 `developer`，相对父提交为 `A result`。不改分工选择、复核、验收或发布规则。

原[「历史版本接续」](../../test/development.test.ts)回环实机 1/1 通过（0 跳过）。首次运行在沙盒内读到 `chosen`，BSD `base64 -w0 pixel.png` 退出 64；改用沙盒 Node 按字节编码后，直接委派、指定开发分工、复核、答复、补充与再次推进均读到指定文本及 PNG，无改动直接委派没有版本差异或交付提交，复核写工具成功且复核版本仍是开发者的树，最终差异没有 `discard.txt`。此组起点是合成历史，不代替真实交付链。

已核对：独立干净工作树基于 `integration/64-macos` 的 `46f0b97`，Apple M4、macOS 27.3 (26C62) arm64、APFS `/dev/disk3s5`、Node v26.15.1、Apple Git 2.50.1。#72 已接入 `/usr/bin/sandbox-exec`（Seatbelt）和 APFS 克隆。

按 #64 Testing Decisions 和 #74 的公开边界：`openWorkspace`、回环工作台委派与报告、真实私有 Git 树及原项目。只让沙盒执行项目命令，不调用正式服务或付费模型。

## 复现

沿用 [#72 本机准备](macos-workspace-72.md)，依赖用 `npm ci --ignore-scripts --no-audit --no-fund --offline`。以下在独立工作树运行：

```sh
node --test --test-timeout=50000 --test-concurrency=2 test/macos-history.test.ts test/apfs-storage.test.ts test/macos-workspace.test.ts test/release-git.test.ts
node --test --test-timeout=55000 --test-name-pattern='历史版本接续|开发保留暂存区' test/development.test.ts
node --test --test-timeout=30000 test/versions.test.ts
npm run check
```

三组分别 14/14（含 APFS 四份 clone ID 同为 `55681452`）、2/2、5/5。表中是首次真实重启实测；复跑树号相同，Run 与提交号重建。`versions.test.ts` 的合成历史与入参观测只作回归，非沙盒实测依据。没有复跑 Windows、离线 npm 构建、浏览器或异常退出清理；未迁移旧私库配置。
