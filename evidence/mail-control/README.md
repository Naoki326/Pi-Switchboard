# 私聊处理已有工作：合成回归

所有数据均在临时 SQLite 工作区生成。使用实际 Express 路由、调度、Pi 回环模型和 Chromium 打包页面。没有调用正式服务、真实工单或付费模型，没有部署。接续前重跑 #8 的交办后端和浏览器用例，12 通过、1 项目交付断言因嵌套隔离跳过。

## 操作和权限

- `src/mail-work.ts` 与输入框共用本地识别。按工作名称子串、编号、当前追问分支上的用户引用和真实交办回执定位；没有全库语义搜索。模糊匹配展示候选，超过 30 项需缩小范围。查名时用「查工作：关键词」最明确。普通分析仍可能调用模型。浏览器标记为 `localOnly` 的查找若服务端不能匹配则拒绝，不升级为模型调用。查询时的记录和实时卡片分开，交付正文从原报告接口按需读取。
- `src/mail.ts` 增加可空 `mail.work`，存查找范围和操作回执，独立信件仍然没有 `taskId`，不创建工作副本或新工作。查找结果、提问和交付摘要不作为历史邮件送给模型。独立咨询原有 `read_work_brief` 只读被指明的材料。模型、工具、工作咨询和私聊历史不能确认操作。
- `web/MailWork.tsx` 在原话题核对。`GET /api/mail/:mailId/work/:taskId` 取真实现场和状态摘要值；同路径 `POST` 仅接收原收件人编号、摘要值和指定动作。核对窗口不跟随轮询替换对象。`src/mail-control.ts` 在事务内复查原信、成员、工作、配置、提问和版本，沿用 `src/server.ts` 的排程、协作、停止、答复和交付规则。每封信每项工作只能确认一次；相同提交返回原回执。事务成功后才唤醒或中止，执行后续失败按原执行记录展示。新追问使上一封信未提交的操作失效。沿用工作台本地同源可信单用户边界，不是多租户权限隔离。
- 具体委派每人一项独立执行，不转交责任；按答复继续保留原分工范围。独立复核挂在原交付下，意见回到原黑板，不产生可验收交付。验收与退回都要求具体执行和版本。操作接口没有发布或自动处理冲突选项。原有上线指令仍由发布服务单独判断，跨成员导航不预填或自动发送。

## 结果

类型检查、构建通过。[两次命令输出摘录](test-results.txt)：共 50 项，46 通过，3 失败，1 跳过；非全量测试。

- 新增 `test/mail-control.test.ts` 6 项通过：同名消歧、外部编号、答复正文的名称和编号不改目标、多项分别提交、不同收件人和过期授权、并发及重启重试、事务回滚、真实分工与继续、复核停止、补充和验收。模拟代码退回使用合成版本；浏览器另用临时 Git 树验证实际指定版本。
- 新增 `test/mail-control.browser.ts` 4 项通过。三档视口都从青禾私聊查找两项工作，选定北辰负责的一项，原话题启动、编辑答复并继续、展开原报告、验收、归档和恢复。回读负责人、运行次数、问题、验收目标、另一项工作未执行及私聊未转发。手机另测[指定旧版退回](390-reject.png)、已提交但响应丢失后重试只写一条决定，以及向非负责人发送带冲突授权的上线指令被拒，导航不代发。
- 既有私聊浏览器 11 项通过。项目执行限制：`test/board.test.ts` 和 `test/collaboration.test.ts` 共 3 项失败。前两项直接报 `bwrap: Creating new namespace failed ... (ENOSPC)`；后一项等待咨询信后读空值。用相同的 `lead` 和 `review` 组合单独复现，主执行在「准备独立工作区」即报上述错误，咨询信为 0。`test/handoff.test.ts` 同一原因跳过项目交付断言。需要在允许嵌套命名空间的环境重跑；未验证真实项目开发、实际发布或实体手机键盘。

| 视口 | 按名查找 | 答复并继续 | 核对验收 | 原信回执 |
| --- | --- | --- | --- | --- |
| 1360×900 | [查找](1360-search.png) | [答复](1360-answer.png) | [验收](1360-accept.png) | [回执](1360-receipt.png) |
| 390×844 | [查找](390-search.png) | [答复](390-answer.png) | [验收](390-accept.png) | [回执](390-receipt.png) |
| 320×640 | [查找](320-search.png) | [答复](320-answer.png) | [验收](320-accept.png) | [回执](320-receipt.png) |

小屏长表单可滚动；脚本检查横向溢出和实际点击结果。截图含合成数据，执行短码和时间随运行变化。

## 复现

在依赖已安装、`CHROME` 指向 Chromium 可执行文件的环境执行。主回归遇到上述隔离限制时退出非零，补充回归需另行运行。

```sh
npm run check
npm run build
node --test --test-concurrency=3 test/mail-work.test.ts test/handoff.test.ts test/team.test.ts test/advance.test.ts test/independent.test.ts test/release.test.ts test/tasks.test.ts test/mail-control.test.ts test/mail-control.browser.ts test/board.test.ts test/collaboration.test.ts
node --test --test-concurrency=2 --test-name-pattern='先聊再做|手机私聊按编号|手机一边讨论|私聊工具默认|私聊外部调用|私聊交办|交办已落库|320×568|390 修改|独立邮件离线收件|停止只影响指定邮件|未唤醒邮件|转交不唤醒' test/browser.ts test/development.browser.ts test/handoff.browser.ts test/mail.test.ts test/profiles.test.ts
```
