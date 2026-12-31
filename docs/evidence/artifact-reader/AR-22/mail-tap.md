# AR-22 手机私聊工作卡点按

`9a6a0af` 修复了空草稿失焦时的布局跳动。原用例连续跑 8 次，每次只点工作卡一次，均打开指定黑板。未改 `test/browser.ts` 的触摸操作或超时。

## 复现与定位

在 `317141d` 复现了 `01dfdf5` 的导航超时。两版的 `web/` 和 `test/browser.ts` 相同。原用例在 `card.tap()` 后等不到 `#desk/1`，`test/browser.ts:959` 报 `page.waitForURL: Timeout 8000ms exceeded.`

原追踪的第二轮中，按下和触摸结束都命中工作卡。输入框失焦时，卡片顶边从 366.84 移到 458.84 CSS 像素，随后 `click` 落在 `.mail-body`。导航没有收到点击。

`b632add` 的 `test/mail-studio.browser.ts` 用两轮回信让内容超过一屏，再触摸空输入框，滚到末尾，点一次工作卡。旧样式下新用例也在 `waitForURL` 超时。离底部足够远时，原滚动位置仍在新范围内，卡片就不会因这次收缩而移动。

独立探针按同样的两轮查询和贴底步骤，在浏览器捕获阶段读取 `clientHeight`、`scrollTop` 和链接矩形。下表单位为 CSS 像素。两次内容高度均为 1214。

| 构建与事件 | 输入区高度 | 阅读区高度 | 阅读区 scrollTop | 卡片顶边 | click 命中 |
| --- | ---: | ---: | ---: | ---: | --- |
| 修复前 touchend | 186 | 562 | 652 | 367.16 | |
| 修复前 blur 到 click | 94 | 654 | 560 | 459.16 | 正文 div |
| 修复后 touchend 到 click | 94 | 654 | 560 | 459.16 | 工作链接 |

`web/mail.tsx` 的 `Composer` 已用 `data-empty` 标记没有草稿、上下文和错误的状态。旧版 `web/mail.css` 还要求输入区没有焦点才收起回复行和提示、缩小输入框和间距。失焦让阅读区增高 92，最大滚动位置从 `1214 - 562` 降到 `1214 - 654`。浏览器在 `blur` 时已把滚动位置限制到新上限。`ResizeObserver` 跟随底部的逻辑不需要改。

现在宽度不超过 980 像素时，空草稿聚焦也保持紧凑。开始输入有效内容或添加附件后仍显示提示。没有拦截触摸、代发点击、锁定滚动或禁用选择。

## 有界验证

Node 26.15.1，Chrome for Testing 145.0.7632.6，临时服务、SQLite 和 lab 回环。先载入任务提供的 `env.sh`。原例和新增用例使用 390 × 844 触控模拟。

| 命令 | 结果 |
| --- | --- |
| `npm run check`、`npm run build` | 均退出 0 |
| `node --test --test-name-pattern='手机私聊滚到末尾\|手机私聊按编号' test/mail-studio.browser.ts test/browser.ts` | 修复后 2 通过 |
| `node --test --test-name-pattern='手机私聊按编号' test/browser.ts` | 另起进程连续 8 次，每次 1 通过、0 失败，单次上限 25 秒 |
| `node --test --test-concurrency=2 test/mail-{studio,source,attachments}.browser.ts` | 14 通过，含新增用例、选区摘录、阅读位置和附件 |
| `node --test --test-name-pattern='只写目标也能讨论\|先聊再做\|会话搜索按内容定位\|手机一边讨论一边私聊' test/browser.ts` | 4 通过，含长消息滚动、回到最新和草稿保留 |
| `node --test --test-concurrency=2 test/mail.test.ts test/mail-{context,work,attachments,control}.test.ts` | 19 通过 |

另用临时 Playwright 探针从工作卡中心开始，用 CDP 发送触摸并向下滑动 8 步，每步 12 像素。390 × 844 与 320 × 568 均滚动了对话，未触发导航。探针与原始日志不提交。

本记录只覆盖该回归。未跑全套、B0 至 B7 或真机。软键盘收放、长按选字和双端交互仍待真机核对及用户复看，不据此判定 AR-22 整体验收通过。
