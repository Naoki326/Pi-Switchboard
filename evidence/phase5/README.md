# 从工作回到设置，再回到原来的工作

[#101](https://github.com/Naoki326/Pi-Switchboard/issues/101) · [五阶段总图](https://github.com/Naoki326/Pi-Switchboard/issues/96)

Gemini 4 Carbon 负责全站视觉、导航、返回与冲突交互。GPT 负责实现、审查、测试和部署。沿用 [阶段四同树基线 4c351ce](https://github.com/Naoki326/Pi-Switchboard/commit/4c351cee7fc530c54c69ba9f75376be95c974293)，没有改动服务端、配置格式、默认值、调度、模型执行或发布机制。这里只放隔离数据；正式入口与生产数据不进仓库。

## 同一批工作，前后怎么比

[桌面浅色之前](before/1440-light) · [之后](after/1440-light) ｜ [手机深色之前](before/390-dark) · [之后](after/390-dark) ｜ [平板之前](before/820-dark) · [之后](after/820-dark) ｜ [320 像素之前](before/320-light) · [之后](after/320-light)

| 场景 | 原来的差异 | 改造与验收 | 对照图 |
| --- | --- | --- | --- |
| 我的一天 | 首页已有暖纸主题，站标和其它页面不一致 | 保留直接答复和独立的待办计数，两问一交付不会缩成一条；只记录一问不唤醒，另一草稿仍在 | [前](before/390-dark/home.jpg) / [后](after/390-dark/home.jpg) |
| 工作、动态、归档和项目 | 从查找进入详情会换一套外壳与强调色 | 统一导航和主按钮。跨项目查找、筛选、焦点、展开及已选版本仍按原路径恢复 | [列表前](before/1440-light/desk.jpg) / [列表后](after/1440-light/desk.jpg) · [项目前](before/390-dark/project-1.jpg) / [项目后](after/390-dark/project-1.jpg) |
| 工作详情 | 深色主题及主次按钮与列表割裂 | 保留桌面三栏、窄屏聚焦和对照。长文保留行宽，代码保留语义色。摘要定位到实际证据行，旧版不被新交付顶替 | [前](before/390-dark/desk-1.jpg) / [后](after/390-dark/desk-1.jpg) |
| 信箱与交办 | 独立信箱收起固定回首页 | 记住进入信箱前的路由，保留话题、草稿、阅读位置和原交付。私聊历史不等于黑板 | [前](before/1440-light/mail.jpg) / [后](after/1440-light/mail.jpg) |
| 团队、成员与管理 | 设置只能绕到成员管理，预设长列表占用手机空间 | 成员管理入口保留，能力页也可按名称打开预设。手机用下拉选预设；固定名录与像素大厅共存，姓名可点击，不靠悬停 | [前](before/390-dark/agents.jpg) / [后](after/390-dark/agents.jpg) · [预设前](before/320-light/profile.jpg) / [预设后](after/320-light/profile.jpg) |
| 能力与设置 | 平铺分类，需先猜分类；保存失败缺少就地恢复 | 分为运行基座、团队装备、自动化。桌面分组侧栏，手机横滑；搜索可直接切换工具或定位可见条目。区分读取失败、未保存、保存成功及并发冲突 | [前](before/1440-light/capabilities.jpg) / [后](after/1440-light/capabilities.jpg) · [手机前](before/390-dark/capabilities.jpg) / [手机后](after/390-dark/capabilities.jpg) |
| MCP、扩展和自动化 | 凭据与常用设置混排，失败提示可能在视口外，工作流待处理筛选会复位 | 高级参数折叠。JSON 错误定位字段，Esc 收起保留编辑内容；事件与流程冲突合并未改字段，步骤按整组核对，不重复启动 | [弹窗前](before/320-light/mcp-editor.jpg) / [弹窗后](after/320-light/mcp-editor.jpg) · [工作流前](before/390-dark/capabilities-workflows.jpg) / [工作流后](after/390-dark/capabilities-workflows.jpg) |

同一工作在首页是**待核验交付**，列表和详情是**待复核**，成员活动是**已交付**。它们分别说明谁要行动、工作处于什么状态、成员做了什么。三处都不表示已验收，更不表示已上线。

## 操作证据

- 原链接 `#capabilities/{settings,storage,tools,skills,mcp,extensions,events,workflows}` 仍指向原面板，工作流记录参数保留。新增 `presets` 指向成员预设。选择模型仍只影响新成员，运行设置和代理分开保存。原有只读工具列表、连接替换和扩展信任边界保留。
- [键盘搜索](actions/1440-search.jpg) → [手机在位开关](actions/320-search.jpg) → 对话往返 → [另一客户端修改后保存](actions/320-conflict.jpg) → [重读、合并、保存并读回](actions/320-saved.jpg)。代理和 MCP 凭据不放入浏览器存储。运行设置和成员预设草稿按页面会话暂存，敏感连接草稿仅在当前页面内存保留，整页重载不恢复。
- [预设生效预览](actions/320-preview.jpg) → [委派选用](actions/profile-assignment.jpg) · [非法请求头定位](actions/320-invalid.jpg) → Esc → 继续编辑 → 取消返回 [MCP 列表](actions/320-mcp.jpg)。[浏览器断言](../../test/settings.browser.ts)核实焦点、命中测试、请求结果和零模型执行。
- [手机编辑流程](actions/workflow-builder-mobile.jpg) · [失败执行与重试入口](actions/workflow-failure.jpg) · [事件关联的工作](actions/events.jpg)。[并发回归](../../test/automation-recovery.browser.ts)用第二次真实写入制造 409，核对停用状态、同字段冲突、定时任务时间和待处理筛选。
- [附件草稿](actions/390-draft.jpg) → [原话题收到回复](actions/390-sent.jpg) · [旧交付](actions/version-320-source.jpg) → [选择代码起点](actions/version-320-form.jpg) → [新工作保留原版链接](actions/version-320-created.jpg) · [核对代码与命令](actions/development.jpg) · [验收后](actions/accepted.jpg)。操作图来自独立场景，不拼成同一条工作记录。

## 复现与测量

在两个独立的 Git 目录准备基线和候选，按锁文件安装依赖并分别构建。项目执行会按 Git 忽略规则取源码，不能把没有独立 Git 根的项目放进外层仓库忽略目录。设置 `CHROME` 为本机 Chromium 路径，`TOUR_PREFIX` 为部署入口的路径部分。不要在正在服务的目录直接构建。

```sh
node evidence/phase5/tour.mjs "$BASE" "$OUT/before"
node evidence/phase5/tour.mjs "$CANDIDATE" "$OUT/after"
node evidence/phase5/perf.mjs "$BASE" "$CANDIDATE" "$OUT/perf.json"
cd "$CANDIDATE"
npm run check
SETTINGS_SHOTS="$OUT/actions" node --test test/settings.browser.ts
node --test --test-concurrency=3 test/browser.ts test/{handoff,inquiry,mail-attachments,mail-control,work-library,responsive-desk,mail-studio,mail-source,hall-motion,artifact-focus,artifact-summary,children,project-git,versions,development,automation,automation-recovery,storage,settings}.browser.ts
node --test --test-concurrency=2 test/{profiles,network,capabilities,storage,guild,team,hall-motion,events,workflows}.test.ts
```

[基线记录](before/tour.json)和[候选记录](after/tour.json)各 160 帧。相同数据脚本，20 个路由或弹窗 × 1440、820、390、320 × 深浅两色。公开代表帧，完整矩阵可重跑。两组均无页面级横向溢出、页面异常或失败响应。按钮内部宽度探针命中首页“待复核”和大厅姓名，逐图复核文字完整。分类栏、预设标签和代码对照允许局部滚动。截图时减少动画，性能另测。隔离服务不挂载存储接口，走查使用空策略样本；清理和错误测试在夹具中执行，不清理正式数据。

[资源样本](perf.json)为 Chromium Headless Shell 161，1360 × 860，每版 5 个新页面交替测量，固定四名成员。取中位数，导航开始到模型选项就绪 68.9 → 67.7 ms，资源编码正文合计 1,102,556 → 1,130,503 字节。往返团队后 CDP 记录的 JS 堆使用量 6.20 → 7.05 MB，DOM 节点 1,155 → 896。保活有内存成本，单次堆快照不是泄漏测试。两版各采 175 个动画帧间隔，p95 均为 133.4 ms，空白页也能测到 100 ms 以上的间隔。未测出帧间隔改善，不能据此声称手机真机流畅或达到 60 fps。

## 回归结果和限制

- 类型检查与隔离构建通过。上述 20 个浏览器测试文件共 131 项，130 通过，0 失败，macOS 按原条件跳过 1 项 Linux OverlayFS 专项。macOS 原生隔离副本已跑通编辑、构建、退回、补充和指定版本验收。9 个后端专项文件共 36 项通过。
- 第三阶段原五文件组在本轮未改基线为 47/56。针对现行工作查询工具、真实会话和失败回执更新模拟模型及断言，复测 56/56，保留对执行、原话题和工作编号的检查。另核对 58 条模拟模型请求，包括工具续调。私聊附言只在原分支可见，没有进入公开答复、执行依据或两块黑板。
- 摘要定位原测试在基线和候选都误找标题。现按正文表格文字定位并断言命中对应行。存储回归只允许窄屏分类栏在自身范围内横滑，页面、面板和弹窗仍逐项检查。
- 早期开发交付回归在两版都因外层 Git 忽略隔离目录而得到空项目。独立 Git 根下同一测试通过。没有绕开沙盒或改动执行逻辑。
- 正式部署核验、独立 Carbon 终审和残余问题见 [第五阶段工单](https://github.com/Naoki326/Pi-Switchboard/issues/101)。以上数字不代表全仓所有测试或物理手机测试。

## 前四阶段上线与验证核对

[总图 #96](https://github.com/Naoki326/Pi-Switchboard/issues/96)记录前四阶段均已上线并验证。四阶段提交均在 `4c351ce` 的历史中。以下核对的是当时上线的实现，不以原型或合并代替上线。

- [x] 一 · 工作详情：[提交 498bb60](https://github.com/Naoki326/Pi-Switchboard/commit/498bb602e080fe1ddd8b8474c8f06254f590fbd2) · [上线结论](https://github.com/Naoki326/Pi-Switchboard/issues/96) · [跨屏回归](https://github.com/Naoki326/Pi-Switchboard/blob/498bb602e080fe1ddd8b8474c8f06254f590fbd2/test/responsive-desk.browser.ts)。桌面三栏，手机聚焦与对照；跨宽度保留草稿，两窗独立滚动，切回仍读旧版。隔离验收 23/23；上线依据为总图，未见单独回执。
- [x] 二 · 首页与工作：[口径 #97](https://github.com/Naoki326/Pi-Switchboard/issues/97#issuecomment-8251823701) · [原型 #98](https://github.com/Naoki326/Pi-Switchboard/issues/98#issuecomment-8253088299) · [提交 3abb9b6](https://github.com/Naoki326/Pi-Switchboard/commit/3abb9b6dd3ae36af801b6255c2f28d78866eb81f) · [上线、截图及 36 项专项通过](https://github.com/Naoki326/Pi-Switchboard/issues/102#issuecomment-8253352585) · [跨项目回归](https://github.com/Naoki326/Pi-Switchboard/blob/3abb9b6dd3ae36af801b6255c2f28d78866eb81f/test/work-library.browser.ts)。两问一交付仅记录一问后剩两项，另一草稿保留；零待办也能跨项目查找，返回恢复筛选、焦点、滚动和旧版。#102 已关闭，正文未勾选，依据为上线评论。
- [x] 三 · 信箱与交办：[公开交付至 a62ed79](https://github.com/Naoki326/Pi-Switchboard/compare/744b88834634fda5a6366344811c3bbe2d8f1f84...a62ed79ed337486955d77811aef56c8b96b9663d) · [宿主上线 a5915e2](https://github.com/Naoki326/Pi-Switchboard/issues/99#issuecomment-8255809285) · [前后对比与回放](https://github.com/Naoki326/Pi-Switchboard/tree/0c28044e2f84bee1c63f79305e6bae78898394a4/prototype/mail)。续聊不串草稿，取消摘录零写入，确认只公开选文；仅建档与交给负责人推进分别执行 0、1 次。私聊保留选区出处，追问绑定旧交付。
- [x] 四 · 团队：[工程 b6cb9dd](https://github.com/Naoki326/Pi-Switchboard/commit/b6cb9ddc4204dcb92032048066bccee2afd1d925) · [宿主上线 c33b0cd](https://github.com/Naoki326/Pi-Switchboard/issues/100#issuecomment-8259179096) · [同树合入 4c351ce](https://github.com/Naoki326/Pi-Switchboard/commit/4c351cee7fc530c54c69ba9f75376be95c974293) · [合入后复验](https://github.com/Naoki326/Pi-Switchboard/issues/100#issuecomment-8259904973)。像素大厅配固定姓名入口，区分负责、参与、执行和回报；三项工作、咨询与管理五条返回路径均保留原成员。64 项通过，管理组重跑 2/2；触屏模拟不代表真机帧率。
