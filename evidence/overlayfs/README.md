# Windows + WSL 2：从并行开发到验收（#63 / #79）

2026-12-30 用本仓库作为项目。构建、类型检查通过，共用行为 **11/11**、网页开发 **7/7** 通过，均无跳过。临时工作台重启后选回**第 3 次**交付补充，验收了**第 5 次**成果，没有带入第 4 次的 `later.txt`。仅模型决策由[回环脚本](../../test/provider.ts)提供；未连接付费模型、正式服务或正式数据。

[首版 PNG](first.png) · [补充版 PNG](accepted.png) · [验收现场](verdict.png) · [执行时间、命令读数与私有 Git 记录](runs.json)

## 这次运行核对了什么

- [宿主 Playwright](../../test/development.browser.ts) 从「交代工作」建档、转交北辰并请他推进。青禾和小林于 14:57:34.909 UTC 并行开始，分别改写 `web/today.tsx`。青禾删除草稿、改标题，小林实验后又在青禾的版本上复核。三次分工的 `stat -f -c %T .` 都返回 `overlayfs`。实验能写入、读回，但未改变送审树；分工没有正式提交。
- 北辰从青禾的树 `4ef87d24` 接续。首版和补充版都在隔离命令内离线 `npm run build`，再由[副本内 Playwright](../../test/overlay-preview.ts) 启动回环工作台，核对首页标题和空状态，打开、填写、取消交代窗口并截图。两次均实测 `overlayfs`、仅 `lo`，中文可读。网页能解码图片，图片接口返回的字节与私有提交中的 `evidence/today.png` 一致。
- 第 4 次交付后关闭工作台并等待进程退出，用同一临时数据目录重新启动（回环端口 63293 → 50759）。确认默认选中第 4 次，再切到第 3 次「提出意见」。第 4、5 次的 `sourceRunId` 和提交父版本都指向第 3 次。刷新后验收记录仍指向第 5 次；项目 HEAD、索引、Git 状态和原文件未变，无发布记录。

| 执行 | 私有提交 | 树 | 相对起点的差异 |
|---|---|---|---|
| 3 | `f4fa44ea` | `b6983b67` | 首页标题、首版截图 |
| 4 | `578483f3` | `0d6e3248` | 另加 `later.txt` |
| 5 | `306a1a9b` | `51dbbfdb` | 首页标题、空状态、更新的截图，无草稿、实验或新版文件 |

## 环境与复现

Windows 10.0.26200.10253、Git 2.53.0.windows.3、Node 25.9.0、Chrome 159.0.8154.113。WSL 2.7.8.0，`Ubuntu` 26.04 LTS x86_64，内核 6.18.33.1-microsoft-standard-WSL2，Bubblewrap 0.11.1、Git 2.53.0、Node 25.9.0、Chrome Headless Shell 161.0.8219.4。Windows 上的项目和临时数据通过 WSL 路径访问；基线、修改层和挂载工作目录用 Linux `/var/tmp`（`/dev/sdd` ext4），不是 `/tmp`（tmpfs）。

在仓库根目录用 Git Bash 运行。需能使用非特权用户命名空间、OverlayFS、`flock`，`bwrap --help` 有 `--overlay-src`、`--overlay`、`--disable-userns`。宿主需 Chrome 或设置 `CHROME`。首次准备需联网及 `/var/lib/pi-switchboard` 写权限；本次复用已备好的 Linux 运行时和锁文件依赖，未更新共享环境。

```bash
unset NODE_OPTIONS
export npm_config_script_shell='C:/Program Files/Git/bin/bash.exe'
npm ci --prefer-offline --no-audit --no-fund
# 仅首次准备或依赖变化时，等使用共享环境的执行结束后按需运行：
# bash scripts/prepare-development.sh
# bash scripts/prepare-browser.sh
npm run build
npm run check
node --test test/workspace-contract.test.ts
npm run e2e:development
```

审查修复后在 Windows + WSL 2 复跑，[共用行为](../../test/workspace-contract.test.ts) **12/12**、网页开发 **7/7** 通过，均无跳过。新增用例从活跃邻居的挂载记录取得实际修改层路径，先从 Linux 宿主读到标记，再验证另一副本的文件工具和命令子进程均不能读写它，最后由邻居读回原值。上方截图和执行记录仍是原轮次的证据。

共用行为还覆盖同源并发、实际读写与接续、只读依赖、私有文件和环境隔离、真实宿主回环服务拒连、挂载与隔离失败不回退。命令子进程读取 `/proc/net/{dev,route,ipv6_route}`，断言仅有 `lo` 且 IPv4/IPv6 无非回环路由，不向外网发包。单独复现主流程可用 `node --test --test-name-pattern='OverlayFS 网页交付' test/development.browser.ts`。结果在 `.scratch/screens/overlayfs/`，提交、时间和端口随运行而变；用 `git hash-object first.png accepted.png` 在证据目录核对 `pngBlob`。

[卷占用对照](storage.md) · [停止和异常回收](cleanup.md) · [版本与删除语义](versions.md) · [原生 Linux（#80，未验证）](linux.md)。本次不替代原生 Linux 或 macOS 验收。
