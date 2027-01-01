# Switchboard 独立对话的本机 pi-web 基线

本机 `@agegr/pi-web@0.26.1` 搭配 Pi SDK `1.12.0`。实测同一 `sessionId` 可跨服务重启接续。客户端只提交本轮消息，模型仍收到前文和工具结果。

## 实测

- 先建会话，订阅 SSE，收到 `connected` 后提交 `{type: "prompt", message}`。首轮出现 `tool_execution_start` 和 `tool_execution_end`。模拟模型发出 `part-` 后，等待客户端从 `message_update.assistantMessageEvent` 收到 `text_delta` 才发 `2`。客户端收到两段，随后收到 `message_end` 和 `agent_end`。不能把首次 `message_end` 当作整轮结束。
- 首轮 `read` 读取临时文件。第二轮继续，随后停止服务并重启。`GET /api/sessions/{id}` 的 `context.messages` 中，`toolCall` 和 `toolResult` 的 `toolCallId` 都是 `call_read`。该版本不支持 `POST /api/agent/{id}` 的 `get_messages` 命令，返回 400。
- 第三轮模型请求依次包含 `system, user, assistant, tool, assistant, user, assistant, user`。`assistant.tool_calls[0].id` 与 `tool.tool_call_id` 一致，结果仍是 `isolated-marker`。每次请求的 `messages` 都完整保留上一请求的前缀。用户文本是内容块数组，助手文本是字符串。
- 回环 `openai-completions` 显式设置 `compat.promptCacheKeyMode="enabled"` 时，三轮共四次请求的 `prompt_cache_key` 都等于会话 ID。同目录同模型新建会话，键随 ID 变化，历史为空。默认配置的回环模型未发送该字段。没有测真实缓存命中率，不能外推到其他协议。

## 运行实现

`POST /api/agent/new` 支持 `ensure_session`。`POST /api/agent/{id}` 优先复用活实例，否则按 ID 找文件重开。`GET /api/agent/{id}/events?outputDeltas=1` 提供 SSE。见包内 `.next/server/app/api/agent/` 下对应的 `route.js`。

会话 ID 不保证模型请求带缓存键。`node_modules/@earendil-works/pi-coding-agent/dist/core/sdk.js:271` 传入会话 ID，`pi-ai/dist/api/openai-completions.js:514-525` 再按兼容配置、地址和缓存策略决定是否发送 `prompt_cache_key`。

## 复现

在仓库根目录运行 `python3 -I -B evidence/continuous/pi-web/probe.py`。脚本打印事件、请求角色、缓存键和重启后的历史，已实跑得到 `PASS`。脚本内限时 70 秒。它复制本机发布包到临时目录，复用安装依赖，以独立 HOME、PI_CODING_AGENT_DIR、工作目录及虚构密钥运行 `bin/next-server.js`。服务与模拟模型只监听回环地址，退出时回收进程并删除临时目录。
