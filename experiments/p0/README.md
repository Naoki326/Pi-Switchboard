# P0 · Pi 会话互通、交接与并发

**可以共用历史，不能靠共享文件共同控制执行。** 在本次构建中，pi-web 刷新后能看见外部 SDK 已经写入的内容，看不到尚在流式生成的回复。旧写入进程退出后，新的 pi-web 实例接续了同一个 Session。首版建议见 [ADR 0001](../../docs/adr/0001-session-writer.md)。

## 如何复跑

在项目根目录用 Git Bash 运行。两个命令各自创建全新的临时目录，不需要启动日常 pi-web。脚本是验证工具，不是产品运行时。

```bash
env -u NODE_OPTIONS node experiments/p0/parallel.mjs
env -u NODE_OPTIONS node experiments/p0/interop.mjs
```

- 本次环境为 Windows、Node.js `25.9.0`。`P0_WEB` 默认为 `%USERPROFILE%/AppData/Roaming/npm/node_modules/@agegr/pi-web`。脚本核对包内 `package.json`，实跑 pi-web `0.25.0` 构建 `RcNI1IftXDq3C9qZrLDdl` 和其随附的 SDK `1.11.0`。互通脚本还使用 `../pi-web/node_modules/playwright` `1.63.0` 和本机 Chromium `151.0.7922.10`。可用 `P0_PLAYWRIGHT` 和 `P0_CHROME` 指向已安装的包目录和可执行文件。默认浏览器路径见 [interop.mjs](interop.mjs)。
- **仅作源码对照**的相邻 `../pi-web` 工作树是 `b017cd48425d05aa4952051db2e4fc031c134094`，包 `0.12.2`，其 `node_modules` 中的 SDK `1.2.0`。工作树有既有改动。未启动该版本，未探测日常实例，不由安装包推断日常实例版本。
- [lab.mjs](lab.mjs) 使用独立的用户目录、`PI_CODING_AGENT_DIR`、工作目录和临时目录。子进程不继承日常凭据或预加载脚本。`PI_OFFLINE=1` 关闭启动联网，模型 `p0/echo` 指向随机回环端口的模拟 `openai-completions` 服务，只返回固定文本。`mock` 行记录实际收到的用户和助手消息，不含系统提示。没有真实提供方请求或工具调用。
- [web.mjs](web.mjs) 用 Next 生产模式加载复制的 `.next`。不运行会改写预览密钥的全局启动器，不改动相邻源码。依赖目录通过临时目录联接复用，结束后移除联接。观察进程在创建 `agent` 目录前启动，允许配置和界面状态写入，用 Node 权限检查确认 `sessions` 和下层文件不可写。此限制是实验条件，不是 pi-web 的只读功能或对不可信扩展的沙箱。
- 脚本打印 JSON 行，Next 与 Node 另有启动日志。成功时分别出现 `parallel passed` 和 `interop passed`，以进程正常退出为准。`interop.mjs --inspect` 在通过后短暂保留测试页面供复核。临时目录保留会话和构建副本，绝对路径在输出首行。下列证据为一次完整运行，复跑时 ID、目录、端口和事件交错顺序会变。

## 实测一：发现、打开与刷新

[记录](evidence/interop.jsonl) 第 1 至 10 行给出版本、环境和文件位置。会话根目录为 `%TEMP%/switchboard-p0-3jcd1q/agent/sessions`，工作目录为同一实验根下的 `work`。主会话为 `01a2b891-82cd-74ac-a83d-a377e550437d`。`listed` 取普通列表，`forceListed` 取 `?force=1` 列表，`detail` 为按 ID 读取的 HTTP 状态，`visible` 取普通详情的上下文。每次详情成功都核对 ID、cwd 和路径。

| 观测点 | 实际结果 | 记录行 |
|---|---|---|
| 只创建，不发消息 | 已分配 ID 和文件名，文件不存在。两种列表均无，详情 404。 | 8、10 |
| 首轮已收到 `replyOne` 增量，暂不结束 | 文件已有 `One`，没有助手回复。刚查过空列表的普通查询仍无，按 ID 已是 200，强制列表有。 | 11 至 14 |
| 首轮结束 | 两种列表均有，详情和浏览器都显示 `One` 与 `replyOneDone`。此前已做强制扫描，不能据此推断自然刷新间隔。 | 15 至 25 |
| 页面保持打开，外部 SDK 收到 `replyTwo` 增量 | 文件已有 `Two`。等页面下一次运行状态轮询，页面和普通详情仍只有首轮。pi-web 本地实例存在，但 `isStreaming=false`，运行列表没有该 ID。 | 26 至 31 |
| 保持模型流未结束，刷新页面 | 页面请求 `force=1`，响应 `wrapperRebuilt=true`。出现 `Two`，看不到 SDK 已收到的 `replyTwo`。 | 32 至 38 |
| 外部执行结束，再经过一次页面轮询 | 文件已有 `replyTwoDone`，普通详情和已打开页面仍停在 `Two`。再次刷新才出现完整回复，又一次重建实例。 | 39 至 49 |

`runtime` 来自 `GET /api/agent/{id}` 的 `running`，表示 pi-web 有本地实例。`running` 来自列表的 `runningSessionIds`，表示 pi-web 认为该会话正在执行。两者都不能判断外部 SDK 是否在运行。上述窗口内未观察到自动同步，不断言长时间后一定不会刷新。实验没有从页面向活动会话发送执行命令。页面自身会请求事件流、续约和更新界面状态。

## 实测二：交接与目录隔离

- 第 51 至 54 行记录 SDK 写入进程 `58568` 和观察进程 `28628` 都以 `0` 退出，之后才启动可写的 pi-web `57852`。在新浏览器上下文用 `?session=<id>` 打开，两轮历史仍在。没有带 `cwd` 参数。
- 仅此时向新持有者的内部 `POST /api/agent/{id}` 发送一次 `Three`。模拟服务实际收到 `One, replyOneDone, Two, replyTwoDone, Three`。页面出现 `replyThreeDone`，原文件前缀未变，文件头 ID 一致。见第 58 至 73 行和[浏览器截图](evidence/handoff.png)。[条目链](evidence/chain.json) 只保留文件头、条目关系、角色和停止原因。交接时新增了系统消息，历史连续不等于系统提示与工具环境完全相同。
- 另一个对照会话 `01a2b891-81fa-74ac-a83d-a3753bd50bc3` 在 `work/private` 已写完一轮。普通和强制列表都找不到，详情 404。旧进程退出后，在同卷把它移入默认的 cwd 子目录，新的 pi-web 列表可见，原 ID 详情 200。见第 8、9、53 至 55 行。**目录移动与三轮续写是两个样本**，未把它们当作一次完整的产品交接事务。

## 实测三：同一身份的并行会话

[并发记录](evidence/parallel.jsonl) 第 1、7 行列出临时根目录和两个会话 ID。[sdk.mjs](sdk.mjs) 在同一进程、同一个 cwd 下创建两个 `AgentSession`，共享模型运行时，各自持有 `SessionManager`。`Architect` 和 `runId` 是调用方绑定的标识，不是 Pi 分配的业务身份。

- A 和 B 都已收到第一段文本，模型仍扣住两条流。只对 B 调用 `followUp('Bplus')`，只对 A 调用 `abort()`。A 报 `aborted`，B 仍在流式运行。放行 B 后，B 完成首轮并处理追加消息。B 的同一次派发有两条助手结束事件，不能把第一条 `message_end` 当成 Run 完成。见第 2 至 13 行。
- 释放两者并分别用 `SessionManager.open(file)` 重开，ID 不变。A2 与 B2 均成功。A 的 JSONL 留有 `replyA1` 且标记为 `aborted`，恢复请求只有 `A1, A2`。B 的恢复请求带上了 B1 和 Bplus 的完整问答。两份文件没有混入对方消息。见第 14 至 25 行。
- 这里的恢复是从持久化上下文再执行，不是恢复旧流、未完成的工具或内存队列。停止命令要指向原 Run，不能发给最近一次活跃的 Architect。

## 源码依据

以下均为安装包内路径，除非另有标注。压缩构建用文件和符号定位。

| 一手依据 | 可核实的事实 |
|---|---|
| `node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:719–737,825–845,1378–1397` | 会话文件名先分配。首次出现用户或助手消息后才用 `wx` 建文件，后续直接追加。`open` 加载文件，不提供贯穿会话生命周期的跨进程写锁。 |
| `.next/server/app/api/sessions/route.js`、`sessions/[id]/route.js`、`.next/server/chunks/6429.js` 的 `evictIfDiskAhead` | 列表与运行集合分开。详情优先复用本地实例。强制读取可在实例空闲、磁盘有未知条目时丢弃旧实例，不会接管外部执行。 |
| `.next/server/app/api/agent/[id]/events/route.js`、`.next/static/chunks/app/page-b062a053b84db517.js` 的 `EventSource` 和 `wrapperRebuilt` | 页面订阅本机事件流。服务端可按文件启动本地会话。选中时的续约不是两个进程共同遵守的写锁。 |
| `node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js:836`、`transform-messages.js:172–180` | 此适配器转换模型输入时跳过中止和出错的助手消息，解释了 A 的磁盘与请求差异。 |
| [扩展与 RPC 源码核对](extension.md) | 扩展作用于宿主绑定的会话，标准 RPC 控制其子进程。没有在这些入口找到跨进程交接协议。 |
| **仅相邻源码** `../pi-web/lib/session-links.ts:2–15`、`lib/session-reader.ts:297–319,362–429`、`app/api/sessions/[id]/route.ts:37–54` | 旧版本也有导航参数优先级、列表缓存、按目录查找与空闲刷新逻辑。不把旧版缓存常量当作全局版的承诺。 |

## 推断与未验证项

目录隔离能防止日常 pi-web 通过本次验证的发现路径误开活动会话，不是针对任意本机进程的访问控制。交接可行的依据是旧写入者退出和文件历史连续，不是两个系统已实现互斥。**未验证**热接管、从仍在运行的 pi-web 收回写入权、崩溃时的交接恢复、不同版本互写、跨卷发布、扩展桥接、真实模型或工具副作用。没有做双进程并发写入实验。
