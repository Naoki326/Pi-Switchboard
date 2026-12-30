# 成员能力与工作预设验收

## 同一个成员可以增减能力

在隔离工作台给北辰配置「日常检查」和「设备联调」。成员基础关闭了 `device-debug`，保留 `rider`。在「设备联调」中反过来，开启 `device-debug` 并关闭 `rider`。设置为默认，保存并刷新，成员仍然只有一位。配置过程没有模型请求，也没有发起 MCP 连接。

![同一预设开启和关闭不同服务](overrides.png)

[生效预览](preview.png)仅展示 `device-debug`。[刷新后的成员卡片](team.png)显示两套预设、默认使用「设备联调」。

## 从配置到执行

[网页测试](../../../test/automation.browser.ts)在另一套隔离数据中编辑个人指令，恢复继承，复制并修改预设；用手机检查预览，在转交、工作流、私信和委派中分别选择预设。最后只启动一次直接委派，核对模型请求和实际工具清单。

[工具覆盖](profile-tools.png) · [手机预览](profile-mobile.png) · [委派时选择预设](profile-assignment.png)

[接口及运行测试](../../../test/profiles.test.ts)使用本机模拟模型和真实 Pi 会话：

- 同一成员并行使用基础和另一套预设，比较 `write`、Codemode、技能、MCP 和扩展工具。更新成员基础后，未覆盖的配置跟随变化；工作台停用后，预设不能重新启用。
- 删除预设并重启后，已投递的邮件及黑板答复接续仍使用原预设；尚未派发的新工作流步骤明确失败，不切换到其他模型。
- 负责人指定不同预设发起私信、复核和分工。检查成员回信、执行预设和负责人的汇总记录。模拟模型按脚本选择，不能据此推断真实模型选择预设的质量。

## 在已准备好开发副本与 Chrome 的环境复现

```bash
unset NODE_OPTIONS
export npm_config_script_shell='C:/Program Files/Git/bin/bash.exe'
npm run build
node --test test/profiles.test.ts
node --test --test-name-pattern='成员能力' test/automation.browser.ts
```
