---
status: proposed
---

# 由 Switchboard 持有活动会话，向 pi-web 单向交接

[P0](../../experiments/p0/README.md) 证实，pi-web 打开历史即可建立自己的会话实例，但不能据此跟踪外部 SDK 执行。首版建议让 Switchboard 的单个后端直接使用 Pi SDK，把仍要续用的 Session 保存在独立目录。明确交给 pi-web 后，Switchboard 永久停止向该文件写入。

## 代价

结束一次 Run 不会自动生成 pi-web 链接。交接后要在 Switchboard 继续原任务，使用任务记录和成果开启新 Session。若以后要求两端都能实时控制同一会话，先让两端向同一个持有者发命令，不让两个运行时各自打开文件执行。

[接入选项和交接条件](../architecture.md#pi-接入与会话交接)
