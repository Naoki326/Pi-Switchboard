# 同项目历史代码起点 · 验证记录

使用临时工作台、合成项目、SQLite 和本地 Git 树。来源工作有三次执行，第 3 次的交付已验收，工作已归档。选第 2 次执行的交付，新建同一项目下的另一项工作。320 宽的用例将首次执行设为失败，确认它不出现在候选中，且执行序号不会被误写成交付次数。截图来自隔离副本内的 Chromium，不是正式服务或真实项目数据。

| 桌面 1280 × 900 | 触控模拟 390 × 844 | 触控模拟 320 × 690 |
| --- | --- | --- |
| [选中非验收版新建工作](source.png) | [核对来源并仅记录](form.png) | [新工作刷新后返回原版](created.png) |

在准备好 Node、依赖、Git 和 `CHROME` 的副本中复跑（Bash）：

```sh
npm run check
npm run build
node --test --test-concurrency=2 --test-skip-pattern='单次定时事件自动启动两位成员' test/{versions,tasks,workspace,independent,team,advance,relay,development,project,workflows,artifact,release,release-merge,mindmap,mail-work}.test.ts
node --test --test-concurrency=1 test/{versions,release,artifact,artifact-images}.browser.ts
```

- 本轮在三方合并副本中复跑，类型检查和构建均通过。定向 Node 回归 **60 通过、0 失败、6 跳过**；另以名称排除 1 项需要宿主隔离的定时工作流。不是全量测试。
- [文件与接口](../../../test/versions.test.ts)：含在上述回归中的 5 项均通过。通过服务端建档，重启后用产品的起点解析、检出和快照函数配合本地 Git 独立索引，逐字节核对 PNG 和文本。检查无修改、新增文件、二进制补丁、再次派生及原引用不变。另在建档后让来源继续交付、验收、归档并移开原对象库，重启后核对新工作独立保存的文件。覆盖错误项目、工作、执行、树、缺失历史及路径注入。来源和二次派生的交付行由测试写入临时数据库，不是真实模型交付。
- [浏览器](../../../test/versions.browser.ts)：三档尺寸全部通过。同一命令启动回环服务与 Playwright，实际操作历史交付和项目两个入口、切换项目、仅记录、刷新和返回指定执行；移除来源引用后，页面报错且不建档。检查新工作仍属原项目、未新增项目、无执行或模型请求、页面与弹窗无横向溢出。复跑截图写入 `.scratch/screens/`。
- 冲突补充和历史起点共存：使用合成发布记录和不同的真实 Git 树，核对错工作、未授权、版本不匹配时均不能接续。匹配后，派生工作检出修正版的文本和 PNG。用 [工作区探针](../../../test/observe-workspace.ts) 核对补充请求传入的快照，探针在打开真实隔离层前主动终止。重复请求不重复启动，重放时更换来源被拒绝。
- 浏览器共 **17 通过、0 失败**，包括上述 3 档，以及成果阅读、图片、意见和模拟发布请求。另用回环代理检查 `/switchboard/` 子路径，页面与 `api/desk` 加载通过。未访问正式入口、未发布。
- **未在副本内执行**：请在具备隔离运行环境的 Windows 宿主执行 `node --test test/development.test.ts test/project.test.ts test/workflows.test.ts test/repair.integration.ts`。其中[历史版本接续](../../../test/development.test.ts#L137)通过回环模型与真实项目副本检查直接委派、负责人分工、开发者交回、复核、答复、补充和再次推进。文件测试不能代替宿主隔离链路。
