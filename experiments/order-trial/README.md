# 把订单 A 交给本机模型试修

在 Windows、Linux 或 macOS 的临时工作台上试用。各平台通过现有 `lab` 回环模型和原生 Pi 隔离执行。入口只交一次目标。负责人自行决定是否分工、怎样修复。脚本不生成 B，不核验导出，不合入或上线。

## 复跑阻断与证据留存测试

在仓库根目录使用 Node ≥25.9、系统 Python 3、Git 和已预置的仓库依赖。不要传宿主 `CHROME`，不下载浏览器或模型。

- Windows：按[原生运行准备](../../README.md)安装工具和独立 Chrome Headless Shell。入口检查工作台工具目录中的浏览器。
- Linux：须有原生 Pi 隔离、Bubblewrap 和 OverlayFS。入口检查 `/var/lib/pi-switchboard/runtime/browser/` 下的 `chrome` 包装器和 `chrome-headless-shell-linux64/chrome-headless-shell`。只在[断网工作副本](../../src/linux-workspace.ts)内使用受管的 `/runtime/browser/chrome`，不要在宿主直接运行包装器。
- macOS：沿用工作台的 `SWITCHBOARD_MAC_BROWSERS`，指向已核实的离线浏览器资源目录。

```sh
node --test --test-concurrency=1 --test-timeout=45000 experiments/order-trial/*.test.ts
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

入口停止工作台后，从这次执行的私有快照读取原始字节，不执行代码。先核对最初输入树 `base` 的三个 A 摘要，再要求交付树 `revision` 中的 `index.html` 和 `data.js` 与 A 逐字节相同，`orders.js` 与 A 不同。其他文件保留在私有历史，不进入试用副本。只有测试文件改变、快照缺失或固定文件不符都报 `EVIDENCE`，没有试用候选。

1. 独立保存输出 `review` 指向的 `order-review.json`。其中 `submission` 是提交编号，`runId` 是首次执行，`lastRun` 是交回执行，`inputTree` 是交回执行的直接输入，可能已经包含分工结果。`ordersSha256` 在写副本前取自交付树的 `orders.js`。
2. 人工审阅 `copy` 中的三个只读文件。不要用工作台目录或 `orders-start` 代替。摘要只能证明字节一致，不能证明脚本安全。
3. 仅在明确审阅后，按[独立采集器说明](../order-export/README.md)用支持 `--reviewed` 的版本取件。`$copy` 和 `$trusted_sha` 分别取自上述记录的 `copy` 和 `ordersSha256`。不要从待验目录重新计算可信摘要。保留生成 A 时的 `orders-original.json` 供独立核验。

入口不返回验收通过。真实推理、专业判断、委派、浏览器导出和候选交接尚未由上述测试验证。
