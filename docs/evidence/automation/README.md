# 事件与工作流验收

页面、HTTP 请求、SQLite、Pi 工具和项目副本使用实际实现。测试使用隔离数据库和本地回环模型，不调用付费模型，不向正式工作台写入样例。

## 事件接入

[网页测试](../../../test/automation.browser.ts)配置 `build.result` 等于 `error`，先投递 `passed`，再投递 `error`。页面显示一条未匹配记录和一项新工作，点击链接能看到构建编号。手机停用后再次投递返回 409。保存单次定时任务后关页，后台创建第二项工作，无模型请求。

![事件筛选和工作链接](events.png)

[接口测试](../../../test/events.test.ts)还检查密钥轮换、并发重投、相同编号不同内容被拒绝、重启补发及单次任务不重复。

## 固定工作流

网页创建四步流程，先判断输入，再交给北辰整理。第三步停下来等人确认，第四步由青禾复查。刷新后从「我的一天」进入，确认前只有一次模型请求。

![在第三步等待人工确认](workflow-approval.png)

把第二位成员指向不存在的测试模型，第四步失败。修正模型后在手机重试，第二位成员看到了第一位的成果。此前的步骤没有重新执行。

![失败步骤和重试入口](workflow-failure.png)

把同一工作流绑定到 Webhook。`ok` 分支直接结束；`failed` 分支再次进入人工确认，拒绝后停止。停用工作流后不能再手动启动。

![手动启动和事件触发的独立记录](workflow-events.png)

[接续测试](../../../test/workflows.test.ts)另用单次定时任务启动两位成员。第一位写入 `verification.txt`，第二位从交付版本读取文件。两次执行的版本相同，原目录没有这个文件。另一个场景在独立工作等待确认时关联项目，重启后接续的执行仍没有项目目录。

## 改版后的交互

桌面端从[原来的长表单](builder-before.png)改为[步骤列表与当前步骤并排](workflow-builder.png)。在[手机编辑器](workflow-builder-mobile.png)里移动条件分支，原跳转目标排到它前面时，保存会回到需要重选的那一步。选定新的目标后，再从接口核对步骤顺序、跳转编号和确认事项。

[事件接入](event-choices.png)可以直接从 Webhook 或定时任务开始。手机上切换来源再切回，先前的时间和间隔仍在。保存两小时的周期，重新打开并保存，接口读回的间隔仍是 7200 秒。

## 复现

在已准备好项目开发环境和 Chrome 的电脑上，从仓库根目录依次运行：

```bash
unset NODE_OPTIONS
export npm_config_script_shell='C:/Program Files/Git/bin/bash.exe'
npm run build
node --test test/events.test.ts test/workflows.test.ts
npm run e2e:automation
```

网页测试把截图写入 `.scratch/screens/`。上述测试不代表真实第三方服务已接入，也不证明真实模型的判断质量。