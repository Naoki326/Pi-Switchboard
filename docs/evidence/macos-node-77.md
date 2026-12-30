# #77 · Mac 原生沙盒离线构建

**已完成实机离线并行构建、测试与只读隔离核对。** 独立工作树基线 `46f0b97`，Apple M4 macOS 27.3 (26C62)，APFS `/dev/disk3s5`，`/usr/bin/sandbox-exec`。副本内实测 Node v26.15.1 arm64、npm 11.21.3、esbuild 0.28.2、TypeScript 5.9.3、React 19.3.1。

首个开发用例红：`work: npm: command not found` (127)。挂入只读依赖后 esbuild 仍无法解析 `react-dom/client`，补精确 `NODE_PATH` 后绿，1/1。另用同一起点两份副本，在 `web/app.tsx` 分别写 `offline-left`、`offline-right`，并发 `npm run build` 得到各自标记且无对方标记的 `dist/app.js`（均 775.8kb）。两份 `node --test test/mindmap.test.ts` 各 3/3、`npm run check` 各退出 0，原源码、原产物状态不变。快照只含页面、测试探针和它的 npm 脚本，不含依赖或构建输出。

两份 npm 子进程均可 ESM 导入 React；对 Node、npm 入口和 React 以 `r+` 打开均 `EPERM`；读取模拟宿主 `.npmrc`、原源码、对方源码及 TCP 连接 `192.0.2.1:443` 均 `EPERM`，宿主标记变量缺席。网络为内核拒绝断言，非公网在线性测试。

按 #64 和 #77 以 `openWorkspace` 的命令、文件、快照为验收边界。最终复跑 `development` 首两项、`macos-node`、`macos-sandbox`、`macos-workspace` 实机合计 12/12，0 失败、0 跳过（12.617 秒）；其中回环工作台的无效 Node 路径探针在任何工具或模型调用前失败。缺缓存用例先红（仅给缺失路径），补准备命令后绿：选定历史版本的随机锁摘要不命中，未借用当前项目缓存。npm 子进程也不能列出 Node 同目录文件。

## 本机准备与复验

1. 使用 Apple 芯片、APFS 数据卷、Command Line Tools、[原生沙盒前提](macos-workspace-72.md)。从 [Node 官方发布目录](https://nodejs.org/dist/v26.15.1/) 取得 `node-v26.15.1-darwin-arm64.tar.gz`，核对 `SHASUMS256.txt`（本次 SHA256 `61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515`），解包到可信专用目录，不要用宿主登录目录或项目目录充当工具根。将其 `bin` 放在 PATH 首位，以同一 Node 启动工作台。无需传递用户缓存或登录环境到工作台。
2. 从可信项目根执行以下命令。准备阶段需要预先备好该平台锁定包的 npm 下载缓存（默认 `~/.npm`，也可在准备时设置 `npm_config_cache`）。脚本只复制两份清单，用干净 HOME 和 `npm ci --offline --ignore-scripts --no-audit --no-fund` 安装到专用暂存目录，成功后发布，不从项目的 `node_modules` 复制。实测 302 包；Node 和 `@esbuild/darwin-arm64/bin/esbuild` 经 `file` 确认为 arm64 Mach-O。

```sh
export PATH="/绝对路径/node-v26.15.1-darwin-arm64/bin:$PATH"
node -p 'process.platform+"-"+process.arch+" "+process.version+" "+process.execPath'
npm -v
shasum -a 256 package-lock.json
bash scripts/prepare-macos-node.sh
node --test --test-name-pattern='开发在当前|开发保留暂存区' test/development.test.ts
node --test --test-concurrency=2 test/macos-node.test.ts test/macos-sandbox.test.ts test/macos-workspace.test.ts
```

3. 工作区在 Seatbelt 内读取打开版本的锁文件，按实际 Node 前缀下 `switchboard-deps/darwin-arm64-<锁文件 SHA256>/node_modules` 识别依赖。本次摘要 `ab75816f556815333f5ab29dfcaddac65feb9b0e5910e8d0869108cf58ebeec3`。同一 Node、同一锁的不同工作树可直接复用。只读开放 Node、配套 npm 和该键的依赖；路径解析仅允许精确祖先的元数据，不开放父目录内容。副本外的同 Run 私有链接用于 ESM/TS 解析，独立 HOME、TMPDIR 接收 npm 临时文件。无锁项目仍只有基本 Node 环境。修改锁后需为该版本重新准备并打开副本。

故障定位：运行时错误检查 `process.execPath`、架构及配套 `bin/npm`；缺离线依赖按错误中的摘要核对选定版本而非当前分支。准备报 `ENOTCACHED` 时补齐对应平台下载缓存；若缓存损坏，停用该键后移走损坏目录并重备。工作区不下载、不调用宿主 npm、不在隔离失败时重试宿主命令。本次未覆盖 Intel、其他 Node 发行布局、需要安装脚本的包或浏览器演练。
