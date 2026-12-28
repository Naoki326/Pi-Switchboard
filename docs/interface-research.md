# 从「先问一句」到「请你决定」：成熟协作界面观察

研究问题：没有 Task 时从哪儿找人？已经在做一件事时，临时问同事会不会丢掉眼前的工作？讨论有了结论，怎样决定让谁看到、谁来做？回来时，哪些事需要我？

以下为官方公开界面、产品示意图和操作文档的对照，不是登录实测，也不是新版页面定案。Switchboard 基准为 `3409df0`，领域依据见[协作模型](collaboration.md)。

## 最值得看的一张图

[Basecamp 5 的工作卡和 Pings 同屏原图](https://basecamp.com/assets/images/screenshots/new-for-you.webp)中，主区还在讨论订阅表单设计，右侧能看到联系人、两条私信摘要和其他项目的更新。原工作卡下的评论和右边的个人消息有各自的位置。底部是我的任务、日程、书签和笔记。

[官方说明](https://basecamp.com/features#new-for-you)明确支持不离开当前内容查看通知或给同事发消息；[统一菜单](https://basecamp.com/features#universal-menu)支持随处找人。这不证明打开所有详情都不会丢失编辑位置。值得借鉴的是**我能从眼前这件事联系同事，但我和同事的往来不归这件事所有**。Basecamp 的[项目工具箱](https://basecamp.com/features#project-page)不适合直接套到 Switchboard 的本地目录上。

## 另外四个值得逐项比较的操作

| 操作 | 在官方界面上看什么 | 对 Switchboard 的启发，尚未实施 |
| --- | --- | --- |
| 找林深问一句 | [Zulip 的原图](https://zulip.com/help/_astro/channels-and-topics.q25zXrY7_1B49P2.webp)把私信和频道主题分开。按[私信文档](https://zulip.com/help/direct-messages)，桌面可从右侧人员列表点人进入一对一对话，也可从最近私信续谈；手机从底部私信页进入。 | 不用先找项目、写任务或打开成员配置。入口按人找，进入后能从多件谈话中选一件续谈或另起话题。 |
| 同一个人同时聊两件事 | [Linear Agent 的多对话原图](https://webassets.linear.app/images/ornj730p/production/c9b3effa5d181396c310c11916f95953890d110a-1417x1351.png?q=95&auto=format&dpr=2)底部以话题命名，保留几段同时打开的对话。[官方说明](https://linear.app/docs/linear-agent)区分独立聊天与在工作评论里提及 Agent，换范围时可以新开对话。 | 找到同一个人，不等于把所有历史交给同一个模型上下文。让人看清这次是单独问、沿原话题追问，还是在共同讨论中发言。 |
| 聊出了值得跟进的事 | [ClickUp Chat](https://clickup.com/features/chat)既能从消息建任务，也能关联已有任务。[关联菜单原图](https://images.ctfassets.net/w8fc6tgspyjz/3TsOhUYo69cby40HhV5YN0/94839e14ec13395518093fa96222de83/bento-mobile-1.png)在消息旁列出搜索框和最近工作。[Linear 与 Slack](https://linear.app/docs/slack)还区分单纯关联与同步讨论；[频道线程原图](https://webassets.linear.app/images/ornj730p/production/18da45a9e1f8d905e993d47d20f2ccc3fdbb48d6-1440x1194.png?q=95&auto=format&dpr=2)标出了回复会发到 Slack。文档明确不支持私信线程同步。 | 从具体一句话出发，可以不处理、摘录到已有工作、或据此新开工作。确认时预览将公开的文字和目标；默认不复制整段私聊。建档也不自动启动调查。 |
| 离开后回来处理事情 | [Linear Inbox 原图](https://webassets.linear.app/images/ornj730p/production/b442b340278740de70919c868dce1afca4335fe7-3600x2080.png?q=95&auto=format&dpr=2)按 Priority / Other 分开，逐条说明谁指派、谁提及或什么逾期。[操作文档](https://linear.app/docs/inbox)说明打开通知可直接处理原事项，也可稍后提醒。 | “北辰在等我确定范围”优先于“北辰读了一个文件”。回信、待答复、已答未继续和待验收不是同一件事。读过提醒不等于已决定，作出决定也不等于批准继续运行。 |

另一个容易忽略的细节：[Linear 委派原图](https://webassets.linear.app/images/ornj730p/production/e264d86874df344c2506c7ee7e419b4884c497cf-3600x1516.png?q=95&auto=format&dpr=2)中，Coding Agent 显示在 yann 下方。[委派文档](https://linear.app/docs/assigning-issues)明确负责人仍持有责任，[成员活动说明](https://linear.app/docs/agents-in-linear)明确委派出去的工作还在我的事项中。适合借鉴其关系表达，不照搬只允许人负责的限制。

## 对照改造前的产品（`3409df0`）

以下是研究时的断点，后续实现见[个人办公桌与对话](evidence/commons/README.md)。

1. [黑板](../web/board.tsx)能单独写信，但投递后跳到信箱。[导航](../web/app.tsx)记得最近浏览的工作，不代表这封信来源于它。应区分“我从哪里打开对话”与“我允许对方知道什么”。
2. [摘录操作](../web/mail.tsx)只可写入既有任务，作为留言提交；[新工作](../web/forms.tsx)另行输入目标。讨论先于 Task 时缺少从选定共识直接建档的动作。
3. [工作角标](../web/app.tsx)只数未归档的待答复工作。[可继续、待复核](../web/work.ts)另列，独立回信在信箱。若要回答“今天谁需要我”，不能只看这个数字，也不能把全部事件都计入。

## 用一个情境检验下一轮设计

以下是假设，不是实际 Agent 对话。你还没决定是否做多用户支持，先问林深：“两个人同时打开同一段会话，哪些地方会冲突？”如果答案已足够，交流到此结束，不留下空任务。如果值得查，只把“核对会话写入冲突”变成工作目标，私下的其他顾虑留在原对话。之后北辰拿着两种方案等你取舍，你从请求直接看到依据；只记录选择时不调用模型，确认继续时才按原授权执行。

设计要能让人随时回答：**正在和谁说话？哪些人会看到这句话？这次操作会不会启动工作？** 不以增加多少导航项或是否采用某种分栏作为验收标准。
