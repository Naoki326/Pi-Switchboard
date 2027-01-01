# 把订单 A 交给本机模型试修

仅用于 macOS 的临时工作台。入口只交一次目标。负责人自行决定是否分工、怎样修复。脚本不生成 B，不核验导出，不合入或上线。

## 只复跑阻断与拒答

在仓库根目录使用 Node 26、系统 Python 3 和已安装的仓库依赖。沿用工作台的 `SWITCHBOARD_MAC_BROWSERS`，指向已核实的离线浏览器资源目录。不要传 `CHROME`。测试不启动浏览器或真实模型。

```sh
node --test --test-concurrency=1 --test-timeout=45000 experiments/order-trial/*.test.ts
```

测试在临时目录生成原版 A 和合成方法包。本机夹具只列模型和返回纯文本拒答。即使执行状态为 `succeeded`，没有代码交付也必须报 `BLOCKED`。

## 将来有免费离线推理时试用

1. 把 `A` 设为[订单样本](../order-export/README.md)的 `orders-start` 绝对路径。入口按三个文件的摘要检查原版，只把只读副本登记为项目。
2. 按[离线预置完整方法包](../../docs/import-methods.md)准备受信公开包 `PACKAGE` 和包外来源清单 `MANIFEST`，都在主目录和 Pi 配置树外。不传工作库。清单只列 `skills/pstack-poteto-mode/SKILL.md`，保留手动调用声明。`requirements` 里的 `skills/pstack-poteto-mode/playbooks/bug-fix.md` 须指定 `skills/pstack-poteto-mode/worker.md`，如实列出配套文件、依赖和角色。
3. `BASE` 必须是已知免费、不转发的 `http://127.0.0.1:<端口>/v1`。服务须支持 `GET /v1/models` 和带工具的流式 `POST /v1/chat/completions`。不传密钥，不接受启动命令。仅凭地址不能判断服务是否离线或免费。
4. 显式指定负责人、修复者和核对者的裸模型 ID。修复手册的 `roles["bug-fix"]` 须为 `lab/<DEVELOPER 实际 ID>`。若声明 `lead` 或 `reviewer`，也分别按 `lab/<实际 ID>` 比对。可复用 ID。列表只排除缺项，不能证明可用性或异构。没有实际绑定时不要用占位名启动。

```sh
node experiments/order-trial/run.ts "$A" "$PACKAGE" "$MANIFEST" "$BASE" "$LEAD" "$DEVELOPER" "$REVIEWER"
```

本地条件不符时不联网。查不到模型时不建任务。启动后最多观察 10 分钟，脚本只读取工作和报告，不追加操作。

- `BLOCKED` 退出 1。缺前提、超时或无动作拒答。清理临时工作台。
- `PENDING`、`STAGE` 或 `EVIDENCE` 退出 3。停止服务，保留 `dir` 指向的临时工作台。`PENDING` 列出待答复问题及原执行，`STAGE` 列出阶段提交编号及缺口，`EVIDENCE` 只供复核其他记录。都不进入试用采集。
- `UNVERIFIED` 退出 2。仅在正式提交和报告指向同一变更树时保留临时工作台。按输出的 `dir`、`historyRoot`、`lastRun` 和 `revision` 定位私有历史中的候选，另做实物验收。不要把工作台目录或 `orders-start` 当成修复版。

入口不返回验收通过。真实推理、专业判断、委派、浏览器操作和候选交接尚未由上述测试验证。
