# Issue tracker: GitHub

本仓库的开发工单和规格使用 [Naoki326/Pi-Switchboard 的 GitHub Issues](https://github.com/Naoki326/Pi-Switchboard/issues)。这项约定只适用于开发流程，产品内部的 Task 仍由 Switchboard 自主管理。

在仓库内使用 `gh`。每次会话首次创建工单前，运行 `gh repo view --json nameWithOwner`。目标不是 `Naoki326/Pi-Switchboard` 时，先向用户确认，避免误发到上游仓库或技能来源仓库。

## 工单操作

技能要求发布规格或工单时，创建 GitHub Issue。要求获取关联工单时，读取正文、标签和评论。下列命令中的尖括号表示需替换的参数。

| 操作 | 命令 |
|---|---|
| 创建 | `gh issue create --title "标题" --body "正文"`。多行正文用 `--body-file -` 和带引号的 heredoc。 |
| 读取 | `gh issue view <编号> --json number,title,body,labels,comments` |
| 列表 | `gh issue list --state open --json number,title,body,labels,comments`，按需调整 `--state`、`--label` 和 `--limit`。 |
| 评论 | `gh issue comment <编号> --body "内容"` |
| 分类 | `gh issue edit <编号> --add-label "标签"` 或 `--remove-label "标签"`，见[标签映射](triage-labels.md)。 |
| 关闭 | 先单独评论说明理由，再执行 `gh issue close <编号>`。已关闭的工单可能丢弃 `close --comment` 的评论。 |

## 父子关系与依赖

优先使用 GitHub 原生关系。父子关系表示归属，阻塞关系表示执行顺序。两者分别记录。

- 新建子工单时，在创建命令中加 `--parent <父工单编号>`。已有工单用 `gh issue edit <父工单编号> --add-sub-issue <子工单编号>`。
- 新建时用 `--blocked-by 12,34` 指定前置工单。已有工单用 `gh issue edit <被阻塞工单编号> --add-blocked-by <前置工单编号>`。
- 查询未关闭的阻塞项数量，用 `gh api repos/Naoki326/Pi-Switchboard/issues/<编号> --jq .issue_dependencies_summary.blocked_by`。所有前置工单关闭后才解除阻塞。
- 若 GitHub 不支持相应关系，在子工单正文顶部写 `Part of #<父工单编号>` 或 `Blocked by: #12, #34`。用正文记录阻塞时，逐项核对前置工单状态。

## Pull requests as a triage surface

**PRs as a request surface: no.**

Issue 和 PR 共用编号。类型不明时，先用 `gh pr view <编号>` 确认是否为 PR，再按需读取 Issue。

## Wayfinder

- 用一张带 `wayfinder:map` 标签的工单维护地图，正文保留 Notes、Decisions-so-far 和 Fog。
- 将工作项关联为地图的子工单，按类型使用 `wayfinder:research`、`wayfinder:prototype`、`wayfinder:grilling` 或 `wayfinder:task`。不支持子工单时，同时在地图正文维护任务清单。
- 按地图顺序选择第一张未关闭、没有未解决的阻塞项且无人领取的子工单。领取时执行 `gh issue edit <编号> --add-assignee @me`，作为本次 Wayfinder 会话的首次写入。
- 解决后先评论结论，再关闭工单。将结论摘要和链接追加到地图的 Decisions-so-far。
