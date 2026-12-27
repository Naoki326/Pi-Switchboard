# P0 · Pi Extension 能控制哪个会话？

## 已核实

扩展收发消息和中止操作都指向宿主绑定的 `AgentSession`。标准运行时切换的是本宿主的当前会话，不会接管另一进程。Pi 有独立的子进程 RPC 协议，但以下路径未提供跨进程的会话写入互斥或交接协议。

依据为本机 `@agegr/pi-web/node_modules/@earendil-works/pi-coding-agent` 的 `package.json:2-3`，版本 `1.11.0`。下文 `.js` 和 `.d.ts` 路径相对该包的 `dist/core/`，`docs/` 相对包根目录。

| 操作 | 作用域与源码依据 |
|---|---|
| 收事件 | `AgentSession` 用自己的 `sessionManager` 创建 `ExtensionRunner`，向它派发 `agent_start`、`message_update` 等事件。`pi.on` 注册的处理器由该 runner 调用，`ctx.sessionManager` 指向同一会话。不是全局订阅。见 `agent-session.js:1003-1039,3178-3183`、`extensions/loader.js:223-228`、`extensions/runner.js:649-651,828-834`。 |
| 发消息 | `pi.sendMessage` 发自定义消息，空闲时默认不启动新轮次。`pi.sendUserMessage` 提交用户输入，流式运行时须指定 `steer` 或 `followUp`。两者都调用当前会话的方法，不接受目标会话 ID，返回 `void`。见 `docs/extensions.md:1643-1653,1665-1667`、`extensions/types.d.ts:1333-1346`、`agent-session.js:2955-2974`。 |
| 中止 | `ctx.abort()` 返回 `void`，优先调用宿主的 `abortHandler`，否则异步请求当前会话中止。底层 `AgentSession.abort()` 会等待空闲。`agent_settled` 通知本次运行结束，之后仍可执行延后的动作，不代表写入方已退出。见 `extensions/types.d.ts:268`、`agent-session.js:3014-3020,2167-2178,785-808`。 |
| 切换 | `ctx.switchSession(path)` 属于命令上下文，普通事件和工具上下文没有这个方法。宿主未绑定动作时，默认实现只返回 `{ cancelled: false }`。标准运行时允许取消切换，否则打开目标文件，中止并释放旧会话，再绑定新会话。后续操作用 `withSession` 的新上下文。见 `docs/extensions.md:1320-1322,1471-1476`、`extensions/runner.js:345-360`、`agent-session-runtime.js:123-134,148-174`。 |

**进程间控制。** `pi.events` 供共享同一总线的扩展通信。默认总线是内存中的 Node `EventEmitter`，宿主可另行注入。见 `extensions/loader.js:449-452,471`、`resource-loader.js:268,535`、`event-bus.js:1-18`。另有 RPC 模式，通过子进程标准输入输出传递 JSONL。`prompt`、`abort` 和 `switch_session` 操作该子进程的当前会话或运行时，不按 ID 连接其他 Pi 进程。见 `docs/rpc.md:3,28-30,52`、`../modes/rpc/rpc-mode.js:236-252,268-270,315-327,350-352,494-496`。

**写入互斥。** `SessionManager.open()` 加载已有会话时会建内存索引，遇到需要迁移的旧格式还会重写文件。`_persist()` 首次建文件用 `wx` 排他创建，后续直接 `appendFileSync`，没有持续持有的跨进程写锁。见 `session-manager.js:689-708,741-764,778-790,825-845,1378-1397`。

Task Owner 负责推进工作，不等于 Session 写入方。转交责任不转移写入权。见[领域词表](../../GLOSSARY.md)中的 Owner、Transfer 和 Session Handoff。

## 推测与待验证

若只有 pi-web 的运行时加载扩展，该运行时退出后，扩展也无法继续收发或中止。仅关闭网页是否会使运行时退出、pi-web 是否为目标会话加载扩展并绑定切换动作、如何确认旧写入方不会续写，均待验证。以上是 SDK 源码结论，不是全局 pi-web 0.25.0 实测。
