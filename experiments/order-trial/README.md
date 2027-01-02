# #103 第三阶段订单验收

入口只交办一次。模型选择分工、修复、核对和提交，脚本不代做任何一步。试验使用只含原版 A 的新项目和临时工作台，不连接正式工作库，不合入、不推送、不发布。A2A 和 MCP 由操作员接入，本入口不写接入配置。

## 无模型预检

从仓库根目录运行。需要 Node ≥25.9、Git、已安装的仓库依赖、原生 Pi 隔离和下文列出的受管浏览器。`A` 和 `PACKAGE` 指向已核实的本机材料。不要传全局安装树、凭据文件或正式工作数据。

```sh
A="$PWD/.scratch/close103/orders-start"
PACKAGE="$PWD/.scratch/close103/public-pstack"
MANIFEST="$PWD/experiments/order-trial/public-pstack.json"
MODEL=codebuddy/glm-5.3-flash
node experiments/order-trial/run.ts --preflight "$A" "$PACKAGE" "$MANIFEST" "$MODEL"
```

`PREFLIGHT` 表示 A 的三个摘要、方法入口、配套工作者文件、声明角色及浏览器路径已核对。预检不启动工作台、不联网、不打开模型配置或凭据。预检不证明模型可达，也不验证沙盒内浏览器渲染。

来源清单与公开镜像分开。现用镜像入口是 `skills/poteto-mode/SKILL.md`，Skill 名为 `pstack-poteto-mode`。本机安装树的 `.pi-pstack-source.json` 是安装来源元信息，有公开来源、修订和 Skill 名单，没有 Switchboard 所需的入口路径和 `requirements`。不要把它或安装树当作本试验的来源清单或方法包。试验清单绑定公开镜像，不改全局 Skill。

## 由操作员启动计费运行

先在本机 Pi 中确认 `codebuddy/glm-5.3-flash` 已配置。它必须是 `openai-completions`，使用本机 `127.0.0.1` HTTP `/v1` 接入和既有静态认证，不使用认证命令或刷新。入口从 `getAgentDir()` 传递目录给工作台，由现有 Pi 宿主解析模型。不要把密钥传给试验命令。没有备用模型，也不探测提供方。

先为 `WALL_SECONDS` 和 `MAX_ATTEMPTS` 各选一个正整数。每次调用都可能产生新账单，不要把重跑当成查询结果。

```sh
node experiments/order-trial/run.ts --live "$A" "$PACKAGE" "$MANIFEST" "$MODEL" "$WALL_SECONDS" "$MAX_ATTEMPTS"
```

- 墙钟从启动临时服务前计时，包含建项目、建成员、启动负责人和观察。超时或按 Ctrl+C 时，入口尝试通过现有工作取消接口停止本试验，关闭临时服务并保留证据。墙钟到期最多另留 10 秒收尾，服务超过该期限强制退出，不再派发。`cleanup` 报告实际确认的取消、退出及错误。退出不能证明转发端已停止计算。
- 私有 `board.sqlite` 的触发器在 `outbound_attempts` 插入前拒绝超预算或过期的尝试。并行成员、重试和其他记入同一账本的尝试共享上限，排队或未发出的账本行也占预算。`budget` 在服务退出后只读统计，不读取请求内容。上限是本工作台的受管请求尝试数，不是人民币金额、令牌数或网关内部重试次数。若本地网关有转发或计费行为，先由操作员确认其计费上限。
- `DISPATCH` 记录临时库、工作编号、唯一请求号和上限。不要对该库复发请求。`BLOCKED` 表示派发前失败；`PENDING`、`STAGE`、`EVIDENCE` 和 `UNVERIFIED` 的含义见下文。任何结果都不会写入产品验收状态。

## 独立取件和比较

只在 `UNVERIFIED` 后继续。先独立保存 `order-review.json`，再人工审阅 `copy` 中的三个文件。不要把私库、当前工作副本、运行输出或模型声称已验证当作交付。

在同一机器的 macOS 或 Linux 环境中使用 Python 3、Node 26、已安装的 `playwright-core` 和可用的沙盒 Chrome。首轮在 Windows 运行时，三文件须在本机 POSIX 环境的新 `order-export-copy-*` 临时目录中逐字节复制并设为 `0400`，目录设为 `0500`。不要重新计算可信摘要。独立输入由 `source.py` 生成，不从候选文件提取订单。

```sh
exp=experiments/order-export
run=$(python3 -I "$exp/source.py") &&
  capture=$(node "$exp/proof.mjs" --reviewed "$copy" "$trusted_sha") &&
  python3 -I "$exp/oracle.py" "$run" "$copy" "$capture/observed" "$capture/receipt.sha256"
```

`copy` 从审阅记录取值，Windows 本机转存时使用 POSIX 副本路径。`trusted_sha` 来自记录的 `ordersSha256`，`CHROME` 指向上述本机 Chrome。`proof.mjs` 实际采集两种视口。`oracle.py` 退出 0 且输出 `CSV comparisons 44 mismatches 0`，才说明这份候选通过订单数据比较。退出 1 表示差异，退出 2 表示证据不足或无效。保留采集目录、收据和比较输出。详见[订单 oracle](../order-export/README.md)。

## 复跑阻断与证据留存测试

在仓库根目录运行以下跨平台自测。测试使用回环 HTTP、临时 SQLite 和真实 Git 引用，不调用模型。不要传宿主 `CHROME`，不下载浏览器或模型。

```sh
trial=experiments/order-trial
node --test "$trial/limit.test.ts" "$trial/formal-ref.test.ts" "$trial/outcome.test.ts"
ORDER_TRIAL_TEST_A="$A" ORDER_TRIAL_TEST_PACKAGE="$PACKAGE" \
  node --test "$trial/live-stop.test.ts"
```

第二条使用无响应的本机 HTTP 端点和临时 Pi 配置。它验证一次派发、连接断开、停止状态和账本计数，不验证模型如何处理订单。

旧 `lab` 夹具另需能在 `/usr/bin/python3` 生成 A 的 POSIX 主机。各平台受管浏览器路径如下。

- Windows：按[原生运行准备](../../README.md)安装工具和独立 Chrome Headless Shell。入口检查工作台工具目录中的浏览器。
- Linux：须有原生 Pi 隔离、Bubblewrap 和 OverlayFS。入口检查 `/var/lib/pi-switchboard/runtime/browser/` 下的 `chrome` 包装器和 `chrome-headless-shell-linux64/chrome-headless-shell`。只在[断网工作副本](../../src/linux-workspace.ts)内使用受管的 `/runtime/browser/chrome`，不要在宿主直接运行包装器。
- macOS：沿用工作台的 `SWITCHBOARD_MAC_BROWSERS`，指向已核实的离线浏览器资源目录。

```sh
node --test --test-concurrency=1 --test-timeout=45000 experiments/order-trial/files.test.ts experiments/order-trial/run.test.ts
```

测试在临时目录生成原版 A 和合成方法包。通过 `openWorkspace` 核对无项目锁的三文件副本可写且原件不变。Linux 另在 Bubblewrap 内用离线浏览器渲染摘要匹配的 A，检查脚本生成的订单行。该环境禁止嵌套用户命名空间，渲染探针仅在此隔离内对已知 A 使用 `--no-sandbox`，不用于宿主或待审候选。A 没有 `package-lock.json`，不会挂载按锁文件选择的 `/node_modules`。浏览器能渲染不代表副本有 Playwright，也不证明已取到导出文件。

本机回环夹具只返回文字分析和拒答，不调用真实模型。两次执行都没有工具事件或代码交付。测试在服务关闭后核对原库中的回答和固定输入树，再清理自己的临时目录。负例另核阶段稿、提问、缺失报告和仅多一个 `click.csv` 的 A 树。测试不创建正式提交。

## 使用已确认免费的本机离线模型

1. 把 `A` 设为[订单样本](../order-export/README.md)的 `orders-start` 绝对路径。入口按三个文件的摘要检查原版，只把只读副本登记为项目。
2. 按[离线预置完整方法包](../../docs/import-methods.md)准备受信公开包 `PACKAGE` 和包外来源清单 `MANIFEST`，都在主目录和 Pi 配置树外。不传工作库。清单只列 `skills/pstack-poteto-mode/SKILL.md`，保留手动调用声明。`requirements` 里的 `skills/pstack-poteto-mode/playbooks/bug-fix.md` 须指定 `skills/pstack-poteto-mode/worker.md`，如实列出配套文件、依赖和角色。
3. `BASE` 必须是已知免费、不转发的 `http://127.0.0.1:<端口>/v1`。服务须支持 `GET /v1/models` 和带工具的流式 `POST /v1/chat/completions`。不传密钥，不接受启动命令。仅凭地址不能判断服务是否离线或免费。
4. 显式指定负责人、修复者和核对者的裸模型 ID。修复手册的 `roles["bug-fix"]` 须为 `lab/<DEVELOPER 实际 ID>`。若声明 `lead` 或 `reviewer`，也分别按 `lab/<实际 ID>` 比对。可复用 ID。列表只排除缺项，不能证明可用性或异构。没有实际绑定时不要用占位名启动。

```sh
node experiments/order-trial/run.ts "$A" "$PACKAGE" "$MANIFEST" "$BASE" "$LEAD" "$DEVELOPER" "$REVIEWER"
```

本地条件不符时不联网。查不到模型时不建任务。启动后最多观察 10 分钟，脚本只读取工作和报告，不追加操作。

- `BLOCKED` 退出 1。仅限派发前失败，清理临时工作台。
- `PENDING`、`STAGE` 或 `EVIDENCE` 退出 3。保留 `dir` 指向的临时工作台，不进入试用采集。`PENDING` 列出待答复问题及原执行。阶段交件还有下一步时继续等待，否则 `STAGE` 列出阶段提交编号及缺口。
- `EVIDENCE` 表示未核实正式代码交付。派发后原生 Pi 或工作副本启动失败时，查 `status` 和 `error`，不回退到宿主执行。执行状态 `succeeded` 不等于交付。报告没有可信的拒答标志，入口不凭回答内容、空白或工具事件数判断拒答。纯文字分析和拒答都保留在原库中。
- 发出派发请求后，若回执丢失、查询中断、观察超时或关闭服务失败，也按 `EVIDENCE` 保留原库。看 `reason`、`taskId`、`requestId` 和已知的 `runId` 定位原因与记录。
- `UNVERIFIED` 退出 2。正式提交与报告指向同一变更树，且从私有历史取到了待审的三个文件。它们还没有通过业务核验。

## 从固定版本审阅候选

入口停止工作台后，从指定正式交付读取原始字节，不检出或执行代码。它核对私库的 `refs/deliveries/<lastRun>` 精确指向回执中的 `deliveryCommit`，并核对该提交的树与提交记录和执行报告的 `revision` 相同。执行快照不能替代正式引用。

入口核对输入树 `base` 的三个 A 摘要。它要求交付树中的 `index.html` 和 `data.js` 与 A 逐字节相同，`orders.js` 与 A 不同。其他文件留在私有历史，不进入试用副本。只有测试文件改变、正式引用缺失或固定文件不符都报 `EVIDENCE`，不生成试用候选。

1. 独立保存输出 `review` 指向的 `order-review.json`。其中 `submission` 是提交编号，`runId` 是首次执行，`lastRun` 是交回执行，`inputTree` 是交回执行的直接输入，可能已经包含分工结果。`ordersSha256` 在写副本前取自交付树的 `orders.js`。
2. 人工审阅 `copy` 中的三个只读文件。不要用工作台目录或 `orders-start` 代替。摘要只能证明字节一致，不能证明脚本安全。
3. 仅在明确审阅后，按[独立采集器说明](../order-export/README.md)用支持 `--reviewed` 的版本取件。`$copy` 和 `$trusted_sha` 分别取自上述记录的 `copy` 和 `ordersSha256`。不要从待验目录重新计算可信摘要。保留生成 A 时的 `orders-original.json` 供独立核验。

入口不返回验收通过。真实推理、专业判断、委派、浏览器导出和候选交接尚未由上述测试验证。
