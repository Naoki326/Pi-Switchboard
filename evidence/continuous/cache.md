# 长期对话的缓存证据

基线 `5aa004225896db4cb37489e90a4c376ca25e8535`。续用 Session 可以保留 Codex 请求的缓存键。它不保证请求前缀相同，也不保证服务端命中。判断是否读过缓存，要看返回的 usage。

## 已核实的请求构造

对照 Switchboard 安装的 Pi 1.11.0 和本机 pi-web 携带的 Pi 1.12.0。两份 SDK 的 `sdk.js`、`agent.js`、`agent-session.js`、`session-manager.js`、`transcript.js`、`openai-codex-responses.js` 和 `openai-responses-shared.js` 对应实现逐文件相同。以下结论限于 Codex Responses，不能套到所有提供商。

- **键。** `sdk.js:255–271` 和 `agent.js:306–314` 把 SessionManager 的 sessionId 传给请求。`openai-codex-responses.js:180–186,398–432` 在 `cacheRetention` 为 `none` 时省略键，否则取 sessionId，按 `openai-prompt-cache.js:1–8` 截至前 64 个字符，写入 `prompt_cache_key`。后续 `onPayload` 仍可改写。WebSocket 的 `previous_response_id` 是另一种续传机制，不能用它判定缓存读取。
- **消息和系统提示。** `pi.ts:117–124,224–236` 按职责、工作范围、协作和 MCP 组装提示及工具，向 Session 追加本轮输入。SDK 通过 `convertToLlm` 转换消息。`transcript.js:102–112` 和 `openai-responses-shared.js:97–102,186–358` 按模型能力保留中途系统更新或折叠到开头。首条系统提示在 `input` 中，推理模型支持时用 `developer`，否则用 `system`，不放在顶层 `instructions`。历史消息、工具调用及结果也会转换，不是原样重发日志。
- **工具。** `openai-responses-shared.js:74–78` 和 `transcript.js:198–216` 区分三种情况。支持中途系统消息和追加工具时，工具声明随消息就地发送。否则若支持工具搜索，初始声明及截至最后一次删除或重定义的变更折入顶层 `tools`，此后新增可留在原位。其余情况发送当前工具全集。修改工具描述、参数或系统提示可能改动前缀，即使键不变。
- **分支。** `run-session.ts:115–128` 在原叶仍是末端且没有并发写入者时续用；从旧叶或忙碌会话另开分支。`session-manager.js:1257–1301` 为分支生成新 sessionId，记录 `parentSession`，并复制到选定叶的历史。复制的 usage 不能再计一次。
- **计量。** `openai-responses-shared.js:521–531` 把服务端缓存读取和写入分别映射为 `cacheRead` 和 `cacheWrite`，从输入总量扣除两者得到非负 `input`。字段缺失可回落为零。只把正的 `cacheRead` 当作读缓存证据。零值不能证明服务端没有缓存。

## 既有工作为什么分叉

按执行创建顺序核查有明确来源且记录模式的历史。在 493 次 `fork` 中，所选位置之后、这次分叉之前都已有同一 Session 的后续执行。405 次 `separate` 都换了成员。10 次 `resume` 都是同一成员。这里数的是有匹配来源的执行行，不是全部工作、不同会话数或缓存命中次数。不能为了提高复用率强制把旧版本和其他成员的执行接到最新会话上。

```sql
SELECT r.sessionMode, count(*) AS n,
  sum(r.agentId IS NOT s.agentId) AS changed,
  sum(EXISTS(SELECT 1 FROM runs b WHERE b.sessionId=s.sessionId
      AND b.rowid>s.rowid AND b.rowid<r.rowid)) AS later
FROM runs r JOIN runs s ON r.sessionFrom=s.id
WHERE r.sessionMode IS NOT NULL GROUP BY r.sessionMode;
```

另外通过停止和失败用例复现了一种不必要的重建。明确选择阶段版本继续时，旧实现只核对成功结束标记，而这些执行可能只有已接收的投递标记。现在核对这一轮的原始投递及所选位置，验证成功才复用。旧位置后续再分叉；不把阶段版本当成正式交付。见 `test/continuity.test.ts`。

## 正式数据的一次只读观察

**跨轮首条记录有缓存读取。** 在 9 个 Session 中找到 10 条符合条件的跨轮首条助手记录，10 条都报告正的 `cacheRead`。这只能证明这些记录读过缓存，不能证明读到的是上一轮的私有历史。公共系统提示或工具定义也可能贡献缓存读取。

| 范围 | 有效助手记录 | 读取为正 | 非缓存输入 token | 缓存读取 token | 报告的缓存写入 token |
| --- | ---: | ---: | ---: | ---: | ---: |
| 样本全部 | 64 | 24 | 399188 | 197147 | 0 |
| 其中跨轮首条 | 10 | 10 | 43926 | 42354 | 0 |

第二行是第一行的子集。不要相加。没有把助手记录数当作请求次数、账单或成功 Run 数。

### 选样与排重

1. 只读 `runs`，按非空 sessionId 分组。927 组中有 9 组被多次引用。任一行带 `fork` 标记就排除整组，共排除 493 组。重复引用与分支是两个独立判断。
2. 按引用数降序、sessionId 升序，取仅对应一个文件且直接位于本工作区会话目录的前 40 组。只按登记定位，不枚举目录，不跟随父会话。文件头必须匹配 sessionId。带 `parentSession` 的文件整份跳过，包括分支新增部分。此次打开 40 份，额外父标记和读取校验失败均为 0。没有把复制历史按新会话再次计入。
3. 样本有 1 个提供商、1 种提供商与模型组合。脚本只累计 Codex 助手消息中非负安全整数且合计大于零的三个输入字段。本次其他提供商及无效记录均为 0。未读取计费信息做判断。
4. 以 `switchboard.run` 后的 `switchboard.attempt` 标记下一轮，只取其后首条助手消息。若先遇到另一尝试或结束标记，取消这次候选。首条 usage 无效时也不拿后续工具往返补位。判断按文件顺序，不读取标记载荷，不重建消息树。

### 复现

在仓库根目录执行，超时 25 秒。脚本仅输出固定字段的数字；整体失败时静默返回非零状态。

```sh
export PATH=$HOME/.local/share/pi-switchboard/node-v26.15.1-darwin-arm64/bin:$PATH
node -e "const r=require('node:child_process').spawnSync(process.execPath,['--disable-warning=ExperimentalWarning','evidence/continuous/cache-audit.mjs'],{stdio:'inherit',timeout:25000});process.exitCode=r.status??1"
```

`next` 开头的字段对应跨轮子集。正式数据持续变化，复跑可能选中不同样本。数据库查询和各文件读取不是同一时点的快照。另用内存构造的分支、残缺末行、无效首条及同轮多条记录验证了排除规则和文件上限。

### 无法验证

样本优先选多次引用的会话，不代表全站或长期高轮次对话。没有采集请求体、实际键、前缀、服务端保留时间或传输状态，无法归因于续用键，也不能比较 fork 与 resume 的成本。未检查消息内容或运行结果，不能识别未标记的外部复制、重试及日志之外的消耗。未调用模型或发起外部请求。
