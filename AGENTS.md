## 有分歧，先读产品目标

遇到任何分歧，先读根目录的 [GOAL.md](GOAL.md)。用同一真实场景比较方案，说明哪条目标改变了选择、用户会得到什么、要付出什么代价。再核对具体约束和证据，不以现有实现或上次建议直接定案。

## 沿用部署机器的现有入口

每次交付产品改动时，按 [统一入口部署](docs/agents/deployment.md) 查明并沿用这台机器正在使用的入口和服务监听地址。仓库不指定域名、IP、端口或路径前缀，不把其他机器的部署地址写入项目。用户已授权此常规部署，无需重复询问。随机端口和模拟环境只用于验证，不作为交付地址。部署不授权调用付费模型、打断进行中的工作或更改其他服务。

## 产品硬约束：不要让用户管理权限

Switchboard 的日常协作默认允许。除非用户明确要求改变这项决定，禁止在设计、规格、工单、实现或审查中主动引入权限管理、授权预设、分层授权或逐步审批。不要把缺少这些机制当成缺陷或待确认项，也不要换成开关、提醒或确认弹窗。

用户交代目标和限制，负责人自行安排推进。保留现有安全边界，不据此扩大执行范围或删除检查。见 [ADR-0010](docs/adr/0010-no-permission-management.md)。

## Agent skills

### Issue tracker

在 GitHub Issues 管理开发工单。创建、查询或更新工单前，阅读 [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md)。

### Triage labels

使用 Matt Pocock 默认的五种分类标签。分诊或调整标签时，按 [docs/agents/triage-labels.md](docs/agents/triage-labels.md) 映射。

### Domain docs

本仓库采用单上下文布局。探索代码、编写规格或提出设计变更前，按 [docs/agents/domain.md](docs/agents/domain.md) 阅读领域词表和相关 ADR。
